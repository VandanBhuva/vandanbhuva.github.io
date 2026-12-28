---
title: "What if the child exits before its parent calls wait()?"
date: 2026-10-26T12:00:00-04:00
weight: 8
series: "linux-internals"
tags: ["linux","processes","fork","wait"]
description: "Leave a child in the zombie state long enough to inspect it, then collect its exit status and check again."
---

I could tell you what a zombie process was. A child had terminated and its parent hadn't reaped it yet.

Then I was asked what would happen if the child exited before the parent got around to calling `wait()`. My guess was that the parent might wait forever. The event it was waiting for had already happened.

Somehow I had both of those answers in my head at the same time.

## Make the parent late on purpose

Here's `late_wait.c`. The child has exactly one thing to do. It exits with status 7. The parent prints the child's PID and waits for me to hit Enter before it calls `waitpid()`.

```c
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

int main(void)
{
    pid_t child = fork();
    if (child == -1) {
        perror("fork");
        return 1;
    }
    if (child == 0)
        _exit(7);

    printf("child pid=%d. Press Enter to wait.\n", child);
    fflush(stdout);
    getchar();

    int status;
    if (waitpid(child, &status, 0) == -1) {
        perror("waitpid");
        return 1;
    }
    if (WIFEXITED(status))
        printf("exit status=%d\n", WEXITSTATUS(status));
    return 0;
}
```

Use two terminals on the same Linux system. In the first, compile and run the program and leave it sitting at the prompt.

```bash
gcc -std=c11 -Wall -Wextra late_wait.c -o late_wait
./late_wait
```

```text
child pid=475. Press Enter to wait.
```

In the other terminal, replace 475 with the PID from your run.

```bash
ps -o pid,ppid,state,comm -p 475
```

```text
    PID    PPID S COMMAND
    475     474 Z late_wait
```

If you caught the child before it exited, run `ps` again. Leave the first terminal alone until you've seen the `Z`.

## What is 475 waiting for?

Nothing. It's the parent, 474, that's blocked reading input. It hasn't called `waitpid()` yet. The child has finished executing. It won't get another turn on the CPU to run the rest of `late_wait.c`.

Linux has already let go of most of the child's resources, including its user address space. It still has a record of which child exited, how it terminated and some accounting information. That's the zombie we're seeing under PID 475.

Go back to the first terminal and press Enter.

```text
exit status=7
```

That 7 is the part I was missing. The child didn't have to be around to tell the parent anything when it finally called `waitpid()`. Linux had kept the answer.

Run the same `ps` command again. In my run I got just the header.

```text
    PID    PPID S COMMAND
```

Collecting that termination status is called **reaping** the child. The child no longer appears as a zombie. The kernel may still have internal references to clean up, so this observation alone can't tell us when every last kernel object was freed.

## Put the two schedules side by side

```text
Parent gets to wait first

parent    waitpid() ---- blocked --------> gets status 7
child                     exits with 7

Child exits first

parent    reading input ........ waitpid() -> gets status 7
child        exits with 7 ------ zombie ----- reaped
```

The difference is how long the parent spends inside `waitpid()`. In the second case it could spend five minutes waiting for me to hit Enter and still have no need to block waiting for the child.

This example assumes ordinary child handling. Linux also lets a program arrange for automatic reaping, for example by explicitly setting `SIGCHLD` to `SIG_IGN`. In that setup you shouldn't expect to find this zombie or collect the same status later.

## Where does an orphan fit in?

Change which process exits first. If the parent exits while its child is still running, the child can keep running. Linux gives it a new parent, which can be a designated subreaper or the relevant init process. That's the situation people mean when they talk about an orphan.

I keep the two terms straight by asking whose exit I'm talking about. A zombie has itself exited. An orphan lost its parent.

## Quick revision

Was 474 blocked in `waitpid()` when we saw the `Z`? Could 475 still execute another instruction in our program? Where did the 7 come from?

The parent was reading input, the child was finished, and Linux retained its termination status.

For the other timeline, move the pause into the child. Have it wait for Enter before calling `_exit(7)`, and take the parent's `getchar()` out. Leave the parent in `waitpid()`. Which process will be waiting for your keyboard this time?

## Resources

- [waitpid(2), zombies and the SIGCHLD exception](https://man7.org/linux/man-pages/man2/wait.2.html)
- [What _exit(2) leaves behind](https://man7.org/linux/man-pages/man2/_exit.2.html)
- [How Linux chooses a new parent](https://man7.org/linux/man-pages/man2/PR_SET_CHILD_SUBREAPER.2const.html)
- [Process state codes in ps(1)](https://man7.org/linux/man-pages/man1/ps.1.html)
