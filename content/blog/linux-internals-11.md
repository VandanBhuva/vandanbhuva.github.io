---
title: "Understanding callbacks and Linux security hooks"
date: 2026-11-18T12:00:00-05:00
weight: 11
series: "linux-internals"
tags: ["linux", "c", "kernel", "lsm", "apparmor"]
description: "Register add, register multiply and do one calculation. Then follow a signal through Linux to see how AppArmor gets called."
---

How does Linux end up calling `apparmor_task_kill()` when the code that sends a signal never mentions it?

I could follow the signal code up to `security_task_kill()`. I could also see where AppArmor checked whether one process could signal another. What I was missing was the call from one to the other.

It's easier to see what's going on with two functions called `add` and `multiply`.

## When does add run?

How many times will this print `Inside add`? And does it print before or after `Ready`?

```c
#include <stdio.h>

int add(int a, int b)
{
    puts("Inside add");
    return a + b;
}

int main(void)
{
    int (*operation)(int, int) = add;
    puts("Ready");
    int result = operation(3, 5);
    printf("Result = %d\n", result);
}
```

Save it as `pointer.c` and run it on Linux.

```bash
cc -std=c17 -Wall -Wextra pointer.c -o pointer
./pointer
```

```text
Ready
Inside add
Result = 8
```

The only place `main` mentions `add` is *before* it prints `Ready`. By the time we get to the line that runs it, the name `add` is gone.

Take the assignment apart. If I write `int result = add(3, 5);`, C has to run `add` to find out what integer to put in `result`. If I write `operation = add;`, the value I want is a pointer to the function. I could also write `operation = &add;`. Either way, I haven't given it any numbers to add yet.

To read the declaration, start at `operation` and work outwards.

```text
int       (*operation)       (int, int)
 ^              ^                 ^
 |              |                 takes two ints
 |              pointer to a function
 returns an int
```

The parentheses around `*operation` matter. Without them, `int *operation(int, int)` declares a function that returns a pointer to an integer. We want a variable we can point at different functions.

Once we've stored the pointer, `operation(3, 5)` calls whichever function it points to. Here that's `add`, so we get 8.

## Register twice, calculate once

Suppose I want to choose the operation when I set up the calculator. Later on I'd like to call `calculate(3, 5)` without having to tell it which operation I chose.

I'll give the function pointer type a shorter name.

```c
typedef int (*Operation)(int, int);
```

Now I can write `Operation op` instead of `int (*op)(int, int)`. You'll see it in the argument to `register_operation` below.

Here's the second program. Save it as `calculator.c`. Before running it, start at `main` and write down the lines you expect to see. Does `Inside add` appear anywhere this time?

```c
#include <stdio.h>

typedef int (*Operation)(int, int);

static Operation registered_operation;

int add(int a, int b)
{
    puts("Inside add");
    return a + b;
}

int multiply(int a, int b)
{
    puts("Inside multiply");
    return a * b;
}

void register_operation(Operation op)
{
    registered_operation = op;
    puts("Registered");
}

int calculate(int a, int b)
{
    puts("Inside calculate");
    return registered_operation(a, b);
}

int main(void)
{
    register_operation(add);
    register_operation(multiply);

    int result = calculate(3, 5);
    printf("Result = %d\n", result);
}
```

```bash
cc -std=c17 -Wall -Wextra calculator.c -o calculator
./calculator
```

Here's the output on Ubuntu under WSL2.

```text
Registered
Registered
Inside calculate
Inside multiply
Result = 15
```

Two `Registered` lines, one `Inside calculate` and no `Inside add`.

`register_operation` has one assignment in it. The first time through, it copies the pointer to `add` into `registered_operation`. The parameter `op` goes away when the function returns, but the variable we copied it into is declared outside the function and lives for the whole run of the program.

The second call writes to that same variable.

```text
                             registered_operation
Before main                  [ null ]
register_operation(add)      [  •   ] ──► add
register_operation(multiply) [  •   ] ──► multiply
calculate(3, 5)                          multiply(3, 5) → 15
```

We never called through the pointer while it pointed to `add`. The function is still there. We could call `add(3, 5)` directly on the very next line and get 8.

Storing the pointer for later is the **registration**. Calling through it is the **invocation**. We call `multiply` a **callback** because `main` supplied it for another function to call. There's nothing special about the way we wrote `multiply`.

“Later” here is only a couple of lines later, on the same thread. The call is synchronous. `calculate` needs the value from `multiply` before it can return.

There's a fairly important assumption in this calculator. We always register an operation before calculating anything. The initial value of our file-scope pointer is null, and calling through a null pointer is undefined behavior in C.

## Where does AppArmor register?

Back to the original question. If I wanted to find out why this calculator multiplied two numbers, I could stare at `calculate` all day. The line I'd want is in `main`.

For Linux, the equivalent line is in AppArmor's own code. I'm using Linux v6.16 throughout. AppArmor is one of the security implementations that use the Linux Security Modules (LSM) framework. A **hook** gives security code a place to participate in a kernel operation. The hook for checking whether one task may signal another is called `task_kill`.

Look at [this entry in AppArmor's table of hooks](https://github.com/torvalds/linux/blob/v6.16/security/apparmor/lsm.c#L1513).

```c
LSM_HOOK_INIT(task_kill, apparmor_task_kill),
```

Read the two names separately. The first identifies the hook. The second supplies AppArmor's function for that hook. Just like the `add` in `register_operation(add)`, there's no call to `apparmor_task_kill` here.

The comma at the end is a clue. We're in the middle of a table called `apparmor_hooks`. The macro builds one entry. Scroll down to where AppArmor initializes and [you'll see it pass that table to `security_add_hooks()`](https://github.com/torvalds/linux/blob/v6.16/security/apparmor/lsm.c#L2250-L2251). That's when it registers the callbacks.

```text
During AppArmor initialization

    apparmor_hooks
    ┌────────────┬──────────────────────┐
    │ hook       │ callback             │
    ├────────────┼──────────────────────┤
    │ task_kill  │ apparmor_task_kill   │
    └────────────┴──────────────────────┘
                    │
                    ▼
           security_add_hooks(...)
```

I've shown one row. The calculator had room for exactly one pointer because we gave it one variable. Linux can register several checks for a hook. Registering a second check doesn't erase the first as it did in our calculator.

Both `add` and `multiply` take two integers and return an integer. Knowing that alone wouldn't tell you which one to call. The same goes for [the argument and return types Linux specifies for `task_kill`](https://github.com/torvalds/linux/blob/v6.16/include/linux/lsm_hook_defs.h#L254-L255). They tell you what a callback has to look like. The table gives you its name.

## Now send a signal

Suppose process A calls `kill(2001, SIGTERM)`. PID 2001 belongs to a separate process B. Both run as the same ordinary user. Assume B is alive and AppArmor is active. These PIDs are made up, so don't try the call against whatever has PID 2001 on your machine.

There are two processes involved and only one PID in the call. Linux already knows who A is. The thread making the system call is `current`. For B, the kernel [looks up the positive PID](https://github.com/torvalds/linux/blob/v6.16/kernel/signal.c#L1449-L1483) and gets a pointer to the target's `task_struct`, the kernel's record of a task.

In [`check_kill_permission()`](https://github.com/torvalds/linux/blob/v6.16/kernel/signal.c#L783-L833), that pointer is called `t`. The ordinary credential check passes for our two processes. At the bottom of the function we get to the line that started this whole question.

```c
return security_task_kill(t, info, sig, NULL);
```

Follow [`security_task_kill()` into `security/security.c`](https://github.com/torvalds/linux/blob/v6.16/security/security.c#L3657-L3676). This is its entire body.

```c
return call_int_hook(task_kill, p, info, sig, cred);
```

There's `task_kill` again. It's the first name in the table entry we just looked at. That's how the two pieces of code fit together.

`security_task_kill()` is a **wrapper**. The signal code calls it with the details of this request. The wrapper asks the framework to run the checks registered for `task_kill` and returns the result. When the framework reaches AppArmor's entry, it calls [`apparmor_task_kill()`](https://github.com/torvalds/linux/blob/v6.16/security/apparmor/lsm.c#L1016-L1041).

If you have the three files open, follow the first argument. It changes names twice.

```text
check_kill_permission       t ───────┐
security_task_kill          p ───────┼──► B's task_struct
apparmor_task_kill      target ──────┘
```

It's the same pointer. AppArmor can get B's credentials from `target` without looking up 2001 again. The other arguments carry information about the signal, the signal number (`SIGTERM`) and an optional pointer to the sender's credentials. On this path the last argument is `NULL`, which tells the callback to use the current task's credentials.

That explains the `else` branch in AppArmor's function. Follow it and you'll see `current_cred()` passed to `aa_may_signal()`. AppArmor uses the sender's and target's credentials and security labels to check the signal against its policy. The callback returns the result of that check.

## Which function said no?

Suppose AppArmor rejects A's request. Here's the part of the call path we're interested in, with the error coming back up the right side.

```text
A calls kill(2001, SIGTERM)       A gets -1, errno set
          │                                ▲
          ▼                                │
check_kill_permission()                    │
          │                                │
          ▼                                │
security_task_kill()                       │
          │                                │
          ▼                                │
task_kill hook                       negative error
          │                                │
          ▼                                │
apparmor_task_kill()                       │
          │                                │
          ▼                                │
aa_may_signal() ───────────────────────────┘
```

The line worth looking at next is in [`group_send_sig_info()`](https://github.com/torvalds/linux/blob/v6.16/kernel/signal.c#L1409-L1422). It checks the return value from `check_kill_permission()` before going ahead with the send. For our nonzero signal, a zero result lets it try to send the signal. An error skips the send. B never gets this `SIGTERM`.

Now change just the target. A tries to signal C, an unrelated process owned by another user. Assume none of the user IDs checked by `kill_ok_by_cred()` match, the processes are in separate thread groups and A lacks the capability to signal C. Keep the signal as `SIGTERM`.

This time `check_kill_permission()` returns `-EPERM` before it gets to `security_task_kill()`. Even if AppArmor's rules would have allowed this request, nobody asked AppArmor.

That's why the missing line in the calculator's output matters. We knew `add` hadn't run because we'd put a print inside it. With [`kill()`](https://man7.org/linux/man-pages/man2/kill.2.html#RETURN_VALUE), we get a return value and, on failure, an error number. If an ordinary check and a registered check can both produce `EPERM`, seeing `EPERM` alone can't tell us which one ran and rejected the request.

## Quick revision

1. Which name would you search for in both the wrapper and AppArmor's table?
2. If you compiled `apparmor_task_kill()` but left it out of the registration table, would having the right arguments get it called?
3. If A gets `EPERM`, can you tell whether `security_task_kill()` ran?

**Answers.** Search for `task_kill`. Without registration the framework has no reason to call that function for this hook. And the error number alone leaves open the possibility that the ordinary permission check returned early.

## Try moving the calculation

One last change to `calculator.c`. Move the line that initializes `result` between the two registrations. Leave the final `printf` where it is. Will you get 8 or 15? Write down where you expect the second `Registered` to appear, then run it again.

## Resources

- [Beej's Guide to C Programming, §23.7](https://beej.us/guide/bgc/html/split/pointers-iii-pointers-to-pointers-and-more.html#pointers-to-functions) goes through the parentheses in a function pointer declaration.
- [Linux v6.16 signal code](https://github.com/torvalds/linux/blob/v6.16/kernel/signal.c#L783-L833) puts the credential comparisons just above the permission check. Look for the last return in `check_kill_permission()`.
- [AppArmor's callback](https://github.com/torvalds/linux/blob/v6.16/security/apparmor/lsm.c#L1016-L1041) and [its registration entry](https://github.com/torvalds/linux/blob/v6.16/security/apparmor/lsm.c#L1513) are in the same file. Search for `apparmor_task_kill` to jump between them.
