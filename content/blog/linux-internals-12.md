---
title: "What Happens When Multiple Linux Security Modules Disagree?"
date: 2026-11-21T12:00:00-05:00
weight: 12
series: "linux-internals"
tags: ["linux", "kernel", "lsm", "c"]
description: "Reverse three checks and the same request fails with a different error. Then follow a zero through task_kill and task_prctl in Linux 6.16."
---

Can you change the error a caller gets just by reversing the order of three security checks?

Two checks would reject the same request. A would return `-EPERM` (operation not permitted) and B would return `-EACCES` (permission denied). C has no objection and would return zero. First we put the checks in the order A, B, C. Then we try C, B, A.

Before you run the example, write down which error you expect each time. Also write down how many times you expect B to run across **both** attempts.

## Put a print inside each check

Save this as `checks.c`. Each function stands in for a check on that one request, so we can give it a fixed result. The program runs entirely in user space.

```c
#include <errno.h>
#include <stdio.h>

typedef int (*Check)(void);

static int a(void)
{
    puts("A");
    return -EPERM;
}

static int b(void)
{
    puts("B");
    return -EACCES;
}

static int c(void)
{
    puts("C");
    return 0;
}

static int run(Check checks[], size_t count)
{
    for (size_t i = 0; i < count; i++) {
        int rc = checks[i]();
        if (rc != 0)
            return rc;
    }
    return 0;
}

int main(void)
{
    Check forward[] = {a, b, c};
    Check reverse[] = {c, b, a};

    printf("forward returned %d\n", run(forward, 3));
    printf("reverse returned %d\n", run(reverse, 3));
}
```

```bash
cc -std=c17 -Wall -Wextra checks.c -o checks
./checks
```

Here's the output on Ubuntu under WSL2.

```text
A
forward returned -1
C
B
reverse returned -13
```

Look at B. It's in the middle of **both** arrays. Reversing the array didn't move it at all. Yet it ran only once.

`Check` is a pointer to a function that takes no arguments and returns an integer. In `checks[i]()`, the brackets pick a function pointer and the parentheses call the function. If it returns anything other than zero, `run` returns that value immediately.

```text
Order       Calls made                  Never called

A B C       A → -EPERM                  B, C
C B A       C → 0 → B → -EACCES         A
```

If all you had was B's log, you'd see one attempt. The caller made two.

## Where Linux stops

Several Linux Security Modules (LSMs) can register callbacks for the same hook. This is called stacking. For a signal request that reaches [`security_task_kill()` in Linux v6.16](https://github.com/torvalds/linux/blob/v6.16/security/security.c#L3672-L3676), the wrapper passes the target and the signal arguments to `call_int_hook`. That's the part that decides which registered checks get called.

Open [the two macros that implement dispatch](https://github.com/torvalds/linux/blob/v6.16/security/security.c#L961-L978). Read the lower one first. `call_int_hook` initializes the result to the hook's default. It then expands the upper macro once for each possible callback slot. An inactive slot is skipped.

Inside the upper macro, just after an active callback runs, look for these two lines.

```c
if (R != LSM_RET_DEFAULT(HOOK))
    goto LABEL;
```

For [`task_kill`, the default is zero](https://github.com/torvalds/linux/blob/v6.16/include/linux/lsm_hook_defs.h#L254-L257). The label supplied by the lower macro is `OUT`. So when B returns `-EACCES`, execution jumps straight to the end with B's result. That's the same early exit we wrote in C.

The precise rule for `call_int_hook` is **stop at the first result that differs from the hook's default**. If every callback returns the default, or there are no active callbacks, the default comes back.

Our program prints the integer returned by the dispatcher. A process calling [`kill()`](https://man7.org/linux/man-pages/man2/kill.2.html#RETURN_VALUE) would see `-1` for either failure and would check `errno` to tell them apart. And a zero from the security check only lets the kernel continue with the send. It doesn't tell you the target has handled a signal.

## Does zero stop task_prctl?

I was pretty sure about `task_kill`. The line just below it in the hook definitions made me second-guess my answer.

| Hook | Default |
|---|---|
| `task_kill` | `0` |
| `task_prctl` | `-ENOSYS` |

Suppose the first callback returns zero and the second would return `-EPERM`. Zero differs from `-ENOSYS`, so I expected the first callback to stop `task_prctl` right there.

That prediction works if you plug those values into `call_int_hook`. But [`security_task_prctl()`](https://github.com/torvalds/linux/blob/v6.16/security/security.c#L3692-L3708) has its own loop. Look at where the `break` sits.

```c
if (thisrc != LSM_RET_DEFAULT(task_prctl)) {
    rc = thisrc;
    if (thisrc != 0)
        break;
}
```

There are two decisions here. Should we remember this answer? Should we stop asking?

1. The first callback returns `0`. That's different from `-ENOSYS`, so Linux saves the zero in `rc`. The inner condition is false. Keep going.
2. The second callback returns `-EPERM`. Linux saves that result too. This time the inner condition is true, so the loop stops and returns `-EPERM`.

Now change only the second answer to `-ENOSYS`. That means this callback doesn't handle the requested process control operation. The outer condition is false, so it leaves the saved zero alone. With no more callbacks, the wrapper returns zero.

Why bother remembering that zero? Follow the result back to [the `prctl()` system call](https://github.com/torvalds/linux/blob/v6.16/kernel/sys.c#L2474-L2487). If every callback returns `-ENOSYS`, the kernel reaches the `switch` that handles process control options. If the wrapper returns zero, the system call returns zero before it even reaches that `switch`.

## Quick revision

1. B stayed second in both arrays. Why did it run only once?
2. What does `call_int_hook` return if every active callback returns the default?
3. For `task_prctl`, what happens if two callbacks return `0` and then `-ENOSYS`?

**Answers.** Only C let the loop reach B. The generic dispatcher returns the hook's default. The process control wrapper keeps the first callback's zero and returns it to the system call.

When reading a new hook, check its default and then open the wrapper. The line that decides when to stop might be in the wrapper itself.

## Try changing one return value

Change B to return zero and leave both arrays alone. Before recompiling, predict whether the two runs will now print the same error. Then cover the two result lines in the output. Can you still tell which run was which?

## Resources

- [Hook defaults in Linux v6.16](https://github.com/torvalds/linux/blob/v6.16/include/linux/lsm_hook_defs.h#L254-L257). Compare the second argument for `task_kill` and `task_prctl`.
- [The generic dispatcher](https://github.com/torvalds/linux/blob/v6.16/security/security.c#L961-L978). Start at `call_int_hook` and work up to the comparison that jumps to `OUT`.
- [The process control wrapper](https://github.com/torvalds/linux/blob/v6.16/security/security.c#L3692-L3708) and [the code that calls it](https://github.com/torvalds/linux/blob/v6.16/kernel/sys.c#L2474-L2487). Follow a saved zero back to the caller and see why the `switch` never runs.
