---
title: "If the child closes a file, can the parent still use it?"
date: 2026-09-14T12:00:00-04:00
weight: 5
series: "linux-internals"
tags: ["linux","processes","clone","file-descriptors"]
description: "Change one flag in a Linux clone() call and watch what happens to the parent’s file descriptor."
---

My answer to this question was yes. When a process calls `fork()`, the child gets a copy of its file descriptor table. If it closes one entry, the parent still has its own.

Then I came across `CLONE_FILES`. With that flag set, the same answer would be wrong.

I wanted to change just that one thing between two runs. Linux's `clone()` lets us do that.

## What exactly does close remove?

Say a program opens `/dev/null` and Linux hands it file descriptor 3. The number 3 is an index into a table. The entry there refers to an open file description, the kernel object for that open.

Here's the ordinary `fork()` case. I'm only drawing entry 3.

```text
Parent's table   [3] ------+
                           +----> open file description for /dev/null
Child's table    [3] ------+
```

Cross out the bottom arrow. The parent's entry is still there.

Now imagine both tasks use the same table.

```text
Parent ----+
           +----> one table   [3] ----> open file description
Child  ----+
```

There's only one entry to cross out. Once the child closes 3, that slot is free for both tasks.

## Can the child move the parent's place in a file?

Go back to the first drawing. Both arrows end at the same object. For a regular file, that's where Linux keeps the current **file offset**, the position where the next read starts.

Suppose a file contains `ABC`. I open it once, fork, and let the child read one byte and close its descriptor. I know the parent can still read. Will it get `A` or `B`?

Save this as `offset.c`. Pass it a regular file so the two reads have a position to share.

```c
#include <fcntl.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv)
{
    if (argc != 2)
        return 1;
    int fd = open(argv[1], O_RDONLY);
    if (fd == -1) {
        perror("open");
        return 1;
    }

    char byte;
    pid_t child = fork();
    if (child == -1) {
        perror("fork");
        return 1;
    }
    if (child == 0) {
        if (read(fd, &byte, 1) != 1 || close(fd) == -1)
            return 1;
        printf("child read %c\n", byte);
        return 0;
    }

    int status;
    if (waitpid(child, &status, 0) == -1 ||
        !WIFEXITED(status) || WEXITSTATUS(status) != 0)
        return 1;
    if (read(fd, &byte, 1) != 1)
        return 1;
    printf("parent read %c\n", byte);
    close(fd);
    return 0;
}
```

```bash
gcc -std=c11 -Wall -Wextra offset.c -o offset
(
    sample=$(mktemp) || exit 1
    printf ABC > "$sample"
    ./offset "$sample"
    rm -- "$sample"
)
```

```text
child read A
parent read B
```

The child's read advanced the offset from 0 to 1. Closing its descriptor removed the bottom arrow. The parent's arrow still pointed to the same open file description, now at offset 1.

Try opening the same path again in the parent after the wait and reading through that new descriptor. A fresh [`open()`](https://man7.org/linux/man-pages/man2/open.2.html) gives you a new open file description with its own offset starting at 0. You should get `A`.

## Trying both with clone()

I used `/dev/null` because I don't need to read or write any data. I just want to know whether the original descriptor is still open in the parent after the child closes it.

Save this as `tables.c`. I ran it on x86-64 Linux with glibc. The lines worth finding first are the call to `close()` in the child and the line that adds `CLONE_FILES`.

```c
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

static _Alignas(16) char stack[1024 * 1024];

static int close_in_child(void *arg)
{
    int fd = *(int *)arg;
    return close(fd) == -1;
}

int main(int argc, char **argv)
{
    (void)argv;
    int fd = open("/dev/null", O_RDONLY);
    if (fd == -1) {
        perror("open");
        return 1;
    }

    int flags = SIGCHLD;
    if (argc > 1)
        flags |= CLONE_FILES;

    pid_t child = clone(close_in_child, stack + sizeof stack, flags, &fd);
    if (child == -1) {
        perror("clone");
        return 1;
    }

    int status;
    if (waitpid(child, &status, 0) == -1 ||
        !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
        fprintf(stderr, "Could not confirm the child's close\n");
        return 1;
    }

    if (fcntl(fd, F_GETFD) != -1) {
        puts("parent: still open");
        close(fd);
    } else if (errno == EBADF) {
        puts("parent: closed");
    } else {
        perror("fcntl");
        return 1;
    }
    return 0;
}
```

There are a few details here that took more code than the experiment itself.

- The glibc wrapper for `clone()` starts the child in a function we supply. Here it's `close_in_child`. On x86-64 the stack grows down, so we pass the upper end of the space we set aside for it.
- `SIGCHLD` gives us the usual child exit notification. The parent can use `waitpid()` to make sure the child finished successfully before checking the descriptor.
- `fcntl(fd, F_GETFD)` asks for the descriptor's flags. I don't care what the flags are. I care whether Linux tells me the descriptor is invalid with `EBADF`.

Run it once with no extra argument and once with any extra argument. I used `share`.

```bash
gcc -std=c11 -Wall -Wextra tables.c -o tables
./tables
./tables share
```

```text
parent: still open
parent: closed
```

Both runs used `clone()`. In the first, Linux copied the table, just as it would for an ordinary `fork()`. In the second, `CLONE_FILES` made both tasks use the same table.

The other detail that matters is what the parent does between waiting and checking `fd`. It doesn't open another file. If it did, Linux could reuse the slot. I could end up checking a perfectly valid descriptor for an entirely different file.

## Where Linux makes that choice

The two drawings show up almost literally in [Linux 6.16's `copy_files()`](https://github.com/torvalds/linux/blob/v6.16/kernel/fork.c#L1578-L1588). Here `oldf` is the existing descriptor table.

```c
if (clone_flags & CLONE_FILES) {
    atomic_inc(&oldf->count);
    return 0;
}

newf = dup_fd(oldf, NULL);
```

With `CLONE_FILES`, the child keeps a reference to the existing table. The kernel increments the table's reference count and returns. The other path reaches `dup_fd()`, which builds another table. The entry in that copy can still reach the original open file description. That's how we got `B`.

So did we just create a thread by adding `CLONE_FILES`?

No. We only changed how the two tasks use the descriptor table. The child still has a separate address space and its own process ID. Sharing a working directory is another decision again. Linux has a separate flag, `CLONE_FS`, for sharing filesystem information such as the current directory.

## Quick revision

If you wanted to draw the difference between these two runs, how many tables would you put on each diagram? How many times did the program actually open `/dev/null` in each run?

Two tables in the first run, one in the second. Both runs opened the file once.

For a small variation, change `close_in_child()` to return zero without closing anything. Try predicting both lines of output before you recompile. What changes when the child simply exits?

## Resources

- [clone(2), especially CLONE_FILES and CLONE_FS](https://man7.org/linux/man-pages/man2/clone.2.html)
- [What fork(2) copies](https://man7.org/linux/man-pages/man2/fork.2.html)
- [Descriptors and open file descriptions](https://man7.org/linux/man-pages/man2/open.2.html)
- [F_GETFD and descriptor flags](https://man7.org/linux/man-pages/man2/F_GETFD.2const.html)
