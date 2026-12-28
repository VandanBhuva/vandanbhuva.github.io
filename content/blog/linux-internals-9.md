---
title: "Why a PID isn’t always enough"
date: 2026-11-09T12:00:00-05:00
weight: 9
series: "linux-internals"
tags: ["linux","processes","pidfd","python"]
description: "Open a pidfd for a child, reap the child and look at what Linux still knows about the descriptor."
---

In the [first post](/blog/linux-internals-1/) I saved the PID of a background job in a shell variable. A few seconds later I used it to terminate that job.

What if I'd saved the number yesterday?

It's easy to check whether a process with that PID exists today. The harder question is whether it's the same process I saw yesterday. Linux can reuse a PID once the original process is gone. The number in my shell variable won't change when that happens.

Then I came across pidfds and got confused all over again. A PID is an integer. A pidfd is also an integer. What did I gain by keeping a different number?

## Two numbers for one child

I'm using Python for this one because it exposes `pidfd_open()` directly. You'll need Linux 5.3 or later for the system call, Python 3.9 or later with `os.pidfd_open`, and `/proc` mounted for the inspection step. This example was tested on Linux 6.18 under WSL2.

In [the zombie experiment](/blog/linux-internals-8/) there was a moment when the child had finished running but its parent hadn't collected its status. I want to inspect the pidfd at exactly that point too.

Save this as `identity.py`.

```python
import os
import subprocess

def show_pid(fd):
    with open(f"/proc/self/fdinfo/{fd}") as info:
        for line in info:
            if line.startswith("Pid:"):
                print(*line.split())

with subprocess.Popen(["sleep", "2"]) as child:
    fd = os.pidfd_open(child.pid)
    try:
        print(f"child PID = {child.pid}, pidfd = {fd}")
        print("before waiting", end="  ")
        show_pid(fd)
        os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
        print("exited, unreaped", end="  ")
        show_pid(fd)
        child.wait()
        print("reaped", end="  ")
        show_pid(fd)
    finally:
        os.close(fd)
```

```bash
python3 identity.py
```

Here's sample output. Your PID and descriptor number may differ.

```text
child PID = 480, pidfd = 3
before waiting  Pid: 480
exited, unreaped  Pid: 480
reaped  Pid: -1
```

There are two different lookups hiding in that first line.

- **480** is the child's PID. I passed that number to Linux when I asked it to open a pidfd.
- **3** is a slot in the Python process's file descriptor table. I used that number to look up information about the open descriptor.

If another program happens to have an fd 3, it might point to a file, a terminal or something else entirely. You'd need to know whose descriptor table you're looking at.

```text
Python process                         child
  fd table
    [3] ----> pidfd -----------------> sleep (PID 480)
```

The `3` is local to the observer. The reference behind that slot is the useful part.

## Did the child have to be alive for me to see 480?

The middle result settles that question. [`os.waitid()`](https://docs.python.org/3/library/os.html#os.waitid) waits for this particular child to exit. The important flag is [`WNOWAIT`](https://man7.org/linux/man-pages/man2/wait.2.html). It lets Python observe the exit while leaving the status available for another wait. At this point `sleep` has finished and the child is a zombie. Linux still reports 480.

So even the first 480, taken on its own, couldn't prove the child was still running. The middle row gives us a case where we know it wasn't.

Then `child.wait()` collects the status and reaps the child. The descriptor is still open. On this kernel the third read shows `-1`. In [Linux 6.16's `pidfd_show_fdinfo()`](https://github.com/torvalds/linux/blob/v6.16/fs/pidfs.c#L178-L190), the number starts at `-1` and gets filled in if the PID still has a task attached. [Linux 5.3](https://github.com/torvalds/linux/blob/v5.3/kernel/fork.c#L1604-L1610) printed the number differently, so the last line can vary on older kernels.

What if we called `show_pid(fd)` again after `os.close(fd)`? Assuming nothing reused that slot, Python would raise `FileNotFoundError` trying to open the fdinfo file. There's a difference between an open descriptor whose target has been reaped and a descriptor we've closed.

| Operation | What it does here |
|---|---|
| `os.pidfd_open(child.pid)` | Obtains a reference to the process identified at that point. |
| `os.waitid(..., os.WEXITED \| os.WNOWAIT)` | Observes the exit and leaves the child waitable. |
| `child.wait()` | Waits for this child to finish and collects its termination status. |
| `os.close(fd)` | Releases the Python program's file descriptor. |

Keeping a pidfd open doesn't keep `sleep` running. And just closing a pidfd doesn't reap a child.

## Suppose Linux issues 480 again

The experiment didn't show PID reuse. For that part, imagine the following sequence.

```text
Monday     PID 480 belongs to sleep. I open a pidfd for it.
           sleep exits and gets reaped. I keep the fd open.

Tuesday    PID 480 belongs to a different program.
```

A fresh lookup of the number 480 on Tuesday finds Tuesday's process. The descriptor I opened on Monday stays associated with the original identity. It doesn't start referring to the new program.

There's a small but important change to that story. Suppose on Monday I wrote down only the PID. On Tuesday I read it back and passed it to `pidfd_open()`. I'd get a reference to whichever process held 480 when Linux did the lookup. There's no date attached to the integer that tells Linux which process I meant.

So if I want to keep track of Monday's process, Monday is when I need to get the reference.

## Quick revision

1. If two programs both report a pidfd of 3, do they refer to the same process?
2. Can the child finish while I still have the pidfd open?
3. Can I recover yesterday's process identity by opening a pidfd from yesterday's PID today?

The descriptor numbers alone won't tell you. The child can finish, as the zombie observation showed. And a later lookup can't recover a past identity from a number alone.

Try increasing the sleep to ten seconds. In the Python program, open another pidfd for the same live child before the wait. Print both descriptor numbers and call `show_pid()` on each. Make sure to close both descriptors afterwards. This time, predict which numbers will differ and which will match.

## Resources

- [pidfd_open(2) and process lifetime](https://man7.org/linux/man-pages/man2/pidfd_open.2.html)
- [Python os.pidfd_open()](https://docs.python.org/3/library/os.html#os.pidfd_open)
- [Python Popen.wait()](https://docs.python.org/3/library/subprocess.html#subprocess.Popen.wait)
- [What /proc/pid/fdinfo describes](https://man7.org/linux/man-pages/man5/proc_pid_fdinfo.5.html)
