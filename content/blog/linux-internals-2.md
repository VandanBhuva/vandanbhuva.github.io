---
title: "Processes, threads and the confusing world of Linux PIDs"
date: 2026-08-03T12:00:00-04:00
weight: 2
series: "linux-internals"
tags: ["linux","processes","threads"]
description: "Three threads call getpid(). Follow the numbers through /proc and into task_struct to find out which thread is actually running."
---

I had a pretty simple question when I got to `pid` and `tgid` in Linux's `task_struct`. If every thread has its own task structure, is the field called `pid` actually the thread ID?

The two `sleep` processes I used in the [first post](/blog/linux-internals-1/) were a terrible way to answer that. Each had just one thread, so the two numbers I wanted to compare would have been identical.

## Three calls to getpid()

Here's a small Linux program with a main thread A and two workers B and C. All three call the same function. Before running it, try to predict how many different numbers you'll get in each column.

Save this as `threads.c`. I used GCC and glibc on Ubuntu.

```c
#define _GNU_SOURCE
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static void *report(void *arg)
{
    const char *name = arg;
    printf("%s  getpid() = %d  gettid() = %d\n",
           name, getpid(), gettid());
    fflush(stdout);
    sleep(30);
    return NULL;
}

int main(void)
{
    pthread_t workers[2];
    char *names[] = {"B", "C"};

    for (int i = 0; i < 2; i++) {
        int err = pthread_create(&workers[i], NULL, report, names[i]);
        if (err) {
            fprintf(stderr, "pthread_create: %s\n", strerror(err));
            return 1;
        }
    }

    report("A");
    for (int i = 0; i < 2; i++)
        pthread_join(workers[i], NULL);
    return 0;
}
```

`pthread_create()` starts each worker in `report()`. The main thread calls `report()` itself and then waits for the workers to finish with `pthread_join()`. The sleep gives us time to look around in `/proc`.

```bash
gcc -std=c11 -Wall -Wextra -pthread threads.c -o threads
./threads
```

Here's what I got.

```text
B  getpid() = 449  gettid() = 451
C  getpid() = 449  gettid() = 452
A  getpid() = 449  gettid() = 449
```

Look at the last row. A created B and C, yet it printed last. The order in which the threads got to `printf()` tells me very little about which one started the process.

The interesting part is that all three agree they're process 449. Ask them for a thread ID and suddenly there are three answers.

## What 449 means depends on where you saw it

While the program is sleeping, open another terminal on the same Linux system and substitute your own numbers below. The first command lists the threads. The second looks at C.

```bash
ls -1 /proc/449/task
grep -E '^(Tgid|Pid):' /proc/449/task/452/status
```

```text
449
451
452
Tgid:	449
Pid:	452
```

There's the naming problem. For C, `getpid()` printed 449. The file called `status` says `Pid: 452`. Both are right.

Linux groups the threads in this process into a **thread group**. The group takes its ID from its leader, A. That's the thread group ID, or TGID. It's what we ordinarily call the process ID in user space. Each thread also has an ID of its own, the TID.

```text
Process 449   shared address space
   |
   +-- A    TID 449    group leader
   +-- B    TID 451
   +-- C    TID 452
```

All three threads can access the same global variables. Each needs its own stack and register context, though. B can be asleep while C is still working its way through `printf()`.

## Following the names into Linux

Look at the two [system calls in Linux 6.16](https://github.com/torvalds/linux/blob/v6.16/kernel/sys.c#L970-L979). The names on the right are the part I kept mixing up.

| User code | What the kernel returns | Value for C |
|---|---|---|
| `getpid()` | `task_tgid_vnr(current)` | 449 |
| `gettid()` | `task_pid_vnr(current)` | 452 |

`current` refers to the task executing that kernel code. If C makes the call, the kernel is working with C's task structure. It can answer either question from there.

One qualification before comparing the numbers directly. PID namespaces let different observers see different IDs for the same task. The calls above account for that. For the next exercise, assume we're looking at everything from Linux's initial PID namespace.

## Which task is current?

Let's change the numbers and add a separate single-threaded process D.

| Task | TID | TGID | Group leader |
|---|---:|---:|---|
| A | 1000 | 1000 | A |
| B | 1001 | 1000 | A |
| C | 1002 | 1000 | A |
| D | 2000 | 2000 | D |

C makes a system call asking Linux to send a signal to D. Right as the kernel starts handling that request, which of the four tasks is `current`?

It's C. Crossing into the kernel hasn't handed the CPU to D. C is making the request and D is the target. Following `current->group_leader` would take us to A.

```text
current                       C
current->pid                  1002
current->tgid                 1000
current->group_leader->pid    1000
```

That answers my original question. In this example the field called `pid` is indeed the individual thread's ID. The one I wanted for the process as a whole was `tgid`.

## Quick revision

1. Which two columns in the program would be identical for a single-threaded process?
2. If B makes the same request to D, which of the three numbers above changes?

For a single thread, `getpid()` and `gettid()` agree. If B makes the request, only `current->pid` changes, to 1001. Try changing both loop bounds from 2 to 1. How many entries should the new process have under `/proc/<pid>/task`?

## Resources

- [getpid(2) and the thread group ID](https://man7.org/linux/man-pages/man2/getpid.2.html)
- [gettid(2) and the Linux thread ID](https://man7.org/linux/man-pages/man2/gettid.2.html)
- [Per-thread directories under /proc](https://man7.org/linux/man-pages/man5/proc_pid_task.5.html)
- [The Pid and Tgid fields](https://man7.org/linux/man-pages/man5/proc_pid_status.5.html)
- [Linux 6.16 task_struct fields](https://github.com/torvalds/linux/blob/v6.16/include/linux/sched.h#L1054-L1078)
- [What POSIX threads share](https://man7.org/linux/man-pages/man7/pthreads.7.html)
