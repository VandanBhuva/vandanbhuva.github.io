---
title: "How can two tasks overwrite each other’s data on a single CPU?"
date: 2026-12-30T12:00:00-05:00
weight: 15
series: "linux-internals"
tags: ["linux", "ebpf", "concurrency", "c"]
description: "Two calls to the same BPF program use CPU 0's copy of a buffer. When the first caller wakes up, it finds the second caller's ID at the address it saved."
---

If I have eight CPUs and only one task can run on each CPU at a time, why would I ever need more than eight temporary buffers?

Say I give each CPU its own buffer. CPU 0 can use its copy without worrying about what CPU 1 is writing to its copy. I can even arrange for a task that goes to sleep on CPU 0 to wake up and finish on CPU 0.

I'd still have a problem. For the rest of this example we can get rid of the other seven CPUs altogether.

## Two pointers to the same integer

A saves its ID, 1001, in CPU 0's buffer. Halfway through its work it has to wait for a file attribute. B gets the CPU, saves its own ID, 2001, and finishes before A wakes up.

Here's that sequence written out in C. I used one integer for the buffer and put B's code in its own block. By the time we get to the last `printf`, `b` has gone out of scope. Does that change what we get back through `a`?

Save this as `slots.c`. There's only one thread in the program. We're writing down the order of operations ourselves so we can reproduce it every time.

~~~c
#include <stdio.h>

int main(void)
{
    int cpu0;
    int *a = &cpu0;
    *a = 1001;
    printf("A saved %d\n", *a);

    // A waits while B runs to completion.
    {
        int *b = &cpu0;
        *b = 2001;
        printf("B saved %d\n", *b);
    }

    printf("A read  %d\n", *a);
}
~~~

~~~bash
cc -std=c11 -Wall -Wextra slots.c -o slots
./slots
~~~

~~~text
A saved 1001
B saved 2001
A read  2001
~~~

I ran both C examples on Ubuntu under WSL2 with GCC 15.2.

It's fairly obvious where the 2001 came from when the two assignments are a few lines apart. Both `a` and `b` were initialized to `&cpu0`. The closing brace ends the lifetime of B's pointer. The integer B wrote to is still sitting there in `main`.

| At the last `printf` | Answer |
|---|---|
| Does A still have its pointer? | Yes |
| Does the integer `cpu0` still exist? | Yes |
| Can A still read through that pointer? | Yes |
| Does the integer still contain 1001? | No |
| Did A ever reserve the integer for its own use? | No |

The first three answers tell me it's safe to dereference `a`. To rely on finding 1001 there, I'd also need to know who else could write to that address while A was asleep.

In the kernel those two assignments could be **the same line of code** executed twice, once on behalf of each task.

~~~text
Time             1             2             3             4
CPU 0 runs       A             B             B             A
                 write 1001    write 2001    finish        read 2001
Task A           |------------- waiting -------------------|
Task B                         |-------------|
Buffer           1001          2001          2001          2001
~~~

Suppose we made B's write atomic. We could guarantee that A never saw a partially written ID. The output above would still be perfectly legal. A read a perfectly good 2001. It just belonged to B.

## How do two calls end up with the same address?

For a single integer I'd just keep a local variable. Suppose instead that a BPF program checking an executable needs a much larger temporary record. One field holds the caller's ID. Another has room for the value of an extended attribute read from the file.

A per-CPU BPF array looks like a reasonable place to keep that record. I can create an array with just one entry, use key 0 every time and let Linux pick the copy for whichever CPU I'm on.

In the Linux v6.16 [lookup function for a per-CPU array](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/arraymap.c#L241-L250), look for `this_cpu_ptr`. There are two pieces of information involved in that lookup. The key picks the entry and the CPU picks the copy. The caller's ID never enters into it.

| Caller | CPU | Key | Address returned |
|---|---|---|---|
| A | 0 | 0 | CPU 0's copy of entry 0 |
| B on a different CPU | 1 | 0 | CPU 1's copy of entry 0 |
| B on the same CPU | 0 | 0 | CPU 0's copy of entry 0 |

If I'm counting how many times the program ran on CPU 0, I'd like both calls to contribute to the same counter. If I'm halfway through filling in a record for A, I'd quite like B to leave it alone.

Here's how the wait from the C example can come up. A BPF program at the [`bprm_creds_from_file` security hook](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/bpf_lsm.c#L283-L303) can request sleepable execution with [`lsm.s/`](https://github.com/torvalds/linux/blob/v6.16/tools/lib/bpf/libbpf.c#L9553-L9555). It writes the caller's ID and then calls [`bpf_get_file_xattr()`](https://github.com/torvalds/linux/blob/v6.16/fs/bpf_fs_kfuncs.c#L329-L336) to fill in the attribute field. That call can block.

While A waits, B tries to run a completely different executable. The same security program runs again on CPU 0, looks up key 0 in the same map and writes B's ID. B can finish its entire check before A's attribute read returns.

Now suppose A's read succeeds. The attribute field contains the value A asked for. The ID alongside it is 2001. The map lookup succeeded, the pointer is valid and the filesystem returned the right attribute. You could log all three and still miss the wrong ID.

That's a possible sequence of events. The C program reproduces the overwrite in user space. It doesn't tell us how often a particular filesystem read blocks.

## Give A somewhere to keep its record

I'd like to be able to tell B that slot 0 is still in use, even though the task using it hasn't run in 20 ms.

For two slots I only need two bits to keep track of that. Reading from right to left, bit 0 belongs to slot 0 and bit 1 belongs to slot 1. Initially both bits are clear. After A takes slot 0 the bits read `01`. By the time B has a slot of its own they read `11`.

I'm using ordinary C11 here to model how callers can share a pool. Inside a BPF program the atomic operations available to you differ, but you still need a way to reserve a slot and give it back. Save this as `pool.c`. There's a third call to `claim()` tucked inside a `printf` while both slots are occupied.

~~~c
#include <stdatomic.h>
#include <stdio.h>

static int slots[2];
static atomic_uint busy = 0;

static int claim(void)
{
    for (int i = 0; i < 2; i++) {
        unsigned mask = 1u << i;
        unsigned old = atomic_fetch_or(&busy, mask);
        if ((old & mask) == 0)
            return i;
    }
    return -1;
}

static void release(int i)
{
    atomic_fetch_and(&busy, ~(1u << i));
}

int main(void)
{
    int a = claim();
    if (a < 0)
        return 1;
    slots[a] = 1001;

    int b = claim();
    if (b < 0) {
        release(a);
        return 1;
    }
    slots[b] = 2001;
    printf("A owns %d, B owns %d\n", a, b);
    printf("Third claim returned %d\n", claim());

    release(b);
    printf("A read %d\n", slots[a]);
    release(a);
}
~~~

~~~bash
cc -std=c11 -Wall -Wextra pool.c -o pool
./pool
~~~

~~~text
A owns 0, B owns 1
Third claim returned -1
A read 1001
~~~

The slightly odd part of `claim()` is that B tries to set bit 0 even though A has already set it.

```c
unsigned old = atomic_fetch_or(&busy, mask);
```

Setting a bit that's already set leaves it alone. What B wants to know is what was in that bit **before** the operation. That's what it gets back in `old`.

| Attempt | Mask | Old value returned | New value of `busy` | Result |
|---|---|---|---|---|
| A tries slot 0 | `01` | `00` | `01` | A gets slot 0 |
| B tries slot 0 | `01` | `01` | `01` | B keeps looking |
| B tries slot 1 | `10` | `01` | `11` | B gets slot 1 |

On B's second attempt, `old` is still 1. That's why the code tests `old & mask` instead of asking whether `old` is zero. Slot 0 can be busy and slot 1 can be free.

There's no competition between threads in this little program. Bring back the other seven CPUs, though, and two of them could both read `00` before either gets around to marking slot 0 busy. Combining the read and the update in one atomic operation means only one caller can see that bit go from clear to set before it's released.

A finishes that operation long before the file read starts. All it leaves behind while it sleeps is a set bit. B can check the bit and try the next slot. If we held a strict spinlock for the entire read instead, we'd be [sleeping while holding a lock that forbids it](https://docs.kernel.org/6.16/locking/locktypes.html) whenever the read blocked.

## What does `release(b)` actually release?

B got slot 1. When it's done, it calls `release(1)`, which runs this line.

```c
atomic_fetch_and(&busy, ~(1u << i));
```

Both slots are still occupied when we get here. I'll show just the bottom two bits.

```text
busy                 11
1u << 1              10
~(1u << 1)           01

11 AND 01            01
```

The shift picks out B's bit. The `~` flips every bit, leaving a zero in B's position and ones everywhere else. AND with zero clears B's bit. AND with one leaves A's bit alone.

We haven't touched `slots[1]`. It still contains 2001. We've just given the next caller permission to overwrite it.

Now suppose B hits an error after claiming slot 1 and returns without calling `release(b)`. Even after A releases slot 0, `busy` will read `10`. Every future caller will skip slot 1 for as long as that bit stays set. We've leaked half the pool. That's why the error path in `main` calls `release(a)` if the second claim fails. A already owns a slot by then.

## Back to the eight buffers

Imagine all eight callers manage to claim a slot and then all eight go to sleep. How many CPUs are those callers using right now?

Zero. A ninth caller could run on any of the eight CPUs and still fail to get a buffer.

That's the `-1` in the example. If the record was needed to decide whether to allow an `exec`, the caller now has a policy decision to make. Letting the executable run because we ran out of space would skip a required check. Denying the request avoids that, at the cost of occasionally turning away a legitimate caller. You can get that failure on a machine with plenty of idle CPU time.

## One line to move

In `pool.c`, move `release(b);` just above the third claim. Save the result of that claim in an integer, print it and release the slot if the result is nonnegative.

Which slot should the third caller get? And if the third caller writes to it, whose ID should A see?

In my run the middle line changed to `Third claim returned 1`. The last line was still `A read 1001`. A had kept slot 0 right up to its last read.

You can give the first program just as much space. In `slots.c`, replace `int cpu0;` with `int cpu0[2];` and change both occurrences of `&cpu0` to `&cpu0[0]`.

I still got `A read  2001`. The second integer sat unused for the entire run. Where in `pool.c` does B find out it should use that second integer?

When I size the pool, I need to count how many callers might have claimed a buffer and still be waiting to give it back. The CPU count only tells me how many of them can run at once.
