---
title: "If exec never returns, why doesn't the parent wait forever?"
date: 2026-09-28T12:00:00-04:00
weight: 6
series: "linux-internals"
tags: ["linux","processes","exec","fork"]
description: "Follow one PID from a C program into a shell and see how the parent still collects exit status 42."
---

I got stuck on two sentences that seemed perfectly reasonable on their own.

A parent can call `wait()` to wait for its child to finish. A successful `exec()` never returns.

So what if the child calls `exec()`? Does the parent just sit there waiting forever?

I was using “return” for two different things. The quickest way I found to separate them was to put a print statement after `exec` and another after `waitpid` and see which one I could get to run.

## Give the child a different program

Save this as `replace.c`. The child starts out running our C program. Then it asks Linux to run `/bin/sh` with a small command that prints the shell's PID and exits with 42.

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
    if (child == 0) {
        printf("before exec: pid=%d\n", getpid());
        fflush(stdout);
        execl("/bin/sh", "sh", "-c",
              "echo after exec: pid=$$; exit 42", (char *)NULL);
        perror("execl");
        _exit(127);
    }

    int status;
    if (waitpid(child, &status, 0) == -1) {
        perror("waitpid");
        return 1;
    }
    if (!WIFEXITED(status))
        return 1;
    printf("parent: child %d exited with %d\n",
           child, WEXITSTATUS(status));
    return 0;
}
```

`execl()` is one of the C library's ways of calling `execve()`. Here the arguments are short enough to list directly. The shell reads the string following `-c`, and `$$` expands to its PID.

```bash
gcc -std=c11 -Wall -Wextra replace.c -o replace
./replace
```

```text
before exec: pid=459
after exec: pid=459
parent: child 459 exited with 42
```

I got three lines from two processes. The first two lines came from different programs running as the **same child**.

```text
parent                  child 459
  |                         |  C program prints 459
  | waitpid(459, ...)       |
  |                         |  exec replaces the program
  |                         |  shell prints 459
  |                         |  shell exits with 42
  | receives status         x
  | prints 459 and 42
```

That's one possible order. The child can also finish before the parent gets to `waitpid()`.

## Which code was supposed to return?

The line immediately following `execl()` is `perror("execl")`. That line belonged to the old program. Once the shell took its place, there was no C function sitting underneath the shell waiting for it to finish.

The parent still had its own copy of the C program. It was waiting for child 459 to terminate. The shell did exactly that with `exit 42`. After checking `WIFEXITED`, the parent used `WEXITSTATUS` to get the 42 out of the status value.

That's also why I flushed `stdout` before `execl()`. If that first line was still sitting in the C library's memory, replacing the program could take the buffered text with it.

## What survives the change?

Here's what I'd find if I could pause child 459 just before `execl()` and again when the shell starts. Assume its parent stays alive, as it does in this program.

| What we look at | Before | After a successful exec |
|---|---|---|
| PID | 459 | 459 |
| Parent | The process waiting for 459 | Same parent |
| Working directory | Inherited from the parent | Same directory |
| Program code | Our C program | The shell |
| Stack and heap | Belong to the C program | Replaced with the new image |
| File descriptors | Include standard output | Stay open unless marked close-on-exec |
| Credentials | Child's current credentials | Can change depending on the executable and the conditions of the exec |

The file descriptor row explains how a shell can set up output redirection before starting your program. By the time the new program writes to standard output, the shell child may already have arranged for descriptor 1 to lead to a file.

The stack and heap row raised another question when I looked at the kernel source. If the child is still one process, why can I see two memory descriptions during exec?

| Before the replacement is installed | What it describes |
|---|---|
| `current->mm` | The address space of the C program still making the request |
| `bprm->mm` | The proposed address space being prepared for the shell |

`bprm` points to a [`linux_binprm`](https://github.com/torvalds/linux/blob/v6.16/include/linux/binfmts.h). Both descriptions belong to the work of replacing one program. We didn't create a second thread to run the shell.

A script adds an interesting wrinkle. Suppose the executable file starts with `#!/usr/bin/python3`. Linux has to recognize the script format and then examine the interpreter named on that first line. I initially pictured Linux trying interpreters until one worked. The script has already told Linux which one to use. It's the file format Linux is trying to recognize at each step.

## Try making exec return

Change just the first argument to `execl()` to a path you know doesn't exist. Recompile and run it. Now the child can report the error and call `_exit(127)` because the old program is still there to execute those lines.

## Quick revision

1. Which call in our program created child 459?
2. Which program chose the exit status 42?
3. What happens if the shell spends ten seconds doing something before exiting?

`fork()` created the child. The shell chose 42. If the shell takes ten seconds, the parent can spend those ten seconds waiting for the very same child.

One row in the table still deserves a closer look. If the PID stays the same, can the process start making requests under a different user ID? [The next article](/blog/linux-internals-7/) follows that change through four numbers in `/proc`.

## Resources

- [The exec family of C library calls](https://man7.org/linux/man-pages/man3/exec.3.html)
- [execve(2), interpreter scripts and preserved attributes](https://man7.org/linux/man-pages/man2/execve.2.html)
- [Decoding child status with waitpid(2)](https://man7.org/linux/man-pages/man2/wait.2.html)
- [Linux 6.16 exec_binprm()](https://github.com/torvalds/linux/blob/v6.16/fs/exec.c#L1685)
- [Linux 6.16 script handling](https://github.com/torvalds/linux/blob/v6.16/fs/binfmt_script.c)
