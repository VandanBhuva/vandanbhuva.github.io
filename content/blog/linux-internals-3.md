---
title: "What happens when you call fork()?"
date: 2026-08-17T12:00:00-04:00
weight: 3
series: "linux-internals"
tags: ["linux","processes","fork"]
description: "Trace the two return values of fork(), then move one line to see which part of the output order you actually control."
---

I knew `fork()` gave the child its own copy of the parent's variables. My next question was what those variables would be initialized to. If I set `x` to 100 before the call, does the child start with 100 too?

Then I got to this line.

```c
pid_t result = fork();
```

If the child gets a copy of everything, how do the parent and child end up with different values for `result`?

## One line, two answers

Save this as `fork_demo.c`. There's only one call to `fork()` in it. See if you can predict both values of `x` and which two numbers in the output have to match.

```c
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

int main(void)
{
    int x = 100;
    pid_t result = fork();
    if (result == -1) {
        perror("fork");
        return 1;
    }

    if (result == 0) {
        printf("child   pid=%d ppid=%d fork=%d x=%d\n",
               getpid(), getppid(), result, x);
        return 0;
    }

    if (waitpid(result, NULL, 0) == -1) {
        perror("waitpid");
        return 1;
    }
    printf("parent  pid=%d fork=%d x=%d\n", getpid(), result, x);
    return 0;
}
```

```bash
gcc -std=c11 -Wall -Wextra fork_demo.c -o fork_demo
./fork_demo
```

```text
child   pid=433 ppid=432 fork=0 x=100
parent  pid=432 fork=433 x=100
```

Start with 433. The child printed it as its own PID. The parent printed it as the value returned by `fork()`. That's how the parent knew which child to wait for. The 432 under `ppid` points back to the parent.

Read the child's line carefully. It says `fork=0` and `pid=433` right next to each other. Zero is the answer the child got from the call. Its PID is 433.

```text
              parent 432
                x = 100
                fork()
               /      \
       parent 432      child 433
       result = 433    result = 0
       x = 100         x = 100
```

Both processes pick up just after the call. The child doesn't go back to the start of `main()` and run the assignment to `x` again. It begins with the value the parent had at the time of the fork. The assignment to `result` finishes in each process using the return value Linux supplied to that one.

There's a third possible return value, -1. In that case creation failed and only the original process goes down the error path.

## Which part of the output did I arrange?

Look at the parent branch again. It calls `waitpid(result, NULL, 0)` before it prints anything. Here `result` is 433, and passing `NULL` means I'm happy to ignore the child's exit status.

Suppose the scheduler gives the parent the CPU first. It can get as far as `waitpid()` and block because the child hasn't exited yet.

Now suppose the child finishes before the parent even gets there. Linux keeps the child's termination status around, so the wait can succeed straight away.

Either way, I get the child's line first. That output tells me which process **printed** first. It doesn't tell me which one the scheduler chose first.

Try moving the parent's `printf()` above the call to `waitpid()`. Leave the wait itself in place so the parent stays alive. Run it a few times in your terminal. You might get the same order every time. Find the line in the modified program that would force that order. There isn't one.

## How much of the parent does the child get?

For an ordinary, single-threaded program like this one, I find it easier to answer that question one resource at a time.

| What I look at | What the child starts with |
|---|---|
| Local variable `x` | The same value, in its own private address space |
| Execution | A path back from the same call, with a different return value |
| Process identity | A new PID and, here, the caller as its parent |
| Open files | Its own descriptor table with entries referring to the same open files |

The last row is a good reason to be careful with the word “copy.” Making a copy of a table and making copies of everything it points to are different jobs.

## When can the child actually run?

There's a gap between having a task structure for child 433 and being able to schedule it. In [Linux 6.16's `kernel_clone()`](https://github.com/torvalds/linux/blob/v6.16/kernel/fork.c#L2599-L2630), look for two calls, `copy_process()` and `wake_up_new_task()`. Here's the part of the successful path that explains our example, with most of the setup left out.

```text
kernel_clone()
  |
  +-- copy_process()
  |     +-- dup_task_struct()   allocate the child's task structure
  |     +-- copy_files()        set up its file descriptor table
  |     +-- copy_fs()           set up its root and working directory
  |     +-- copy_mm()           set up its address space
  |
  +-- wake_up_new_task()        make the child runnable
```

Look at [the calls inside `copy_process()`](https://github.com/torvalds/linux/blob/v6.16/kernel/fork.c#L2157-L2171). Why are there separate calls for files and memory? Linux can make a different sharing decision for each resource. For our ordinary `fork()`, the two processes get separate descriptor tables and separate address spaces. We'll see what they can still share in [the memory experiment](/blog/linux-internals-4/) and [the file descriptor experiment](/blog/linux-internals-5/).

By the time the parent gets to our `if (result == 0)`, Linux has already made the child runnable. The child could still be waiting for CPU time. It could also have printed its line and exited. That's why I needed `waitpid()` to arrange the output.

## Quick revision

If you set `x` to 500 immediately before `fork()`, what does the child see? Which process gets the child's PID as a return value? Could the parent run first even with the original output?

The child starts with 500. The parent gets the child's PID, and yes, it can run first and spend the next little while waiting.

One more change to try. Set `x = 200` inside the child branch and print `&x` in both processes using `%p` and a cast to `void *`. I expected the values to differ. I expected the addresses to differ too.

## Resources

- [fork(2) and the attributes a child inherits](https://man7.org/linux/man-pages/man2/fork.2.html)
- [waitpid(2) and collecting exit status](https://man7.org/linux/man-pages/man2/wait.2.html)
- [Linux 6.16 process creation](https://github.com/torvalds/linux/blob/v6.16/kernel/fork.c)
- [OSTEP Chapter 5 on the process API](https://pages.cs.wisc.edu/~remzi/OSTEP/cpu-api.pdf)
