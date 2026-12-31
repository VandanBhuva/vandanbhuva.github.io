---
title: "What sleeps when a BPF security check goes to sleep?"
date: 2026-11-30T12:00:00-05:00
weight: 14
series: "linux-internals"
tags: ["linux", "ebpf", "scheduling", "lsm"]
description: "While execve waits for a file attribute, the same CPU can run your editor. What happens to the security check in the meantime?"
---

When we say a BPF program can sleep, which process would you expect to see asleep in `ps`?

Say I run `./converter input.pdf`. Somewhere in the middle of `execve()`, a BPF program checks a file attribute on `./converter`. The filesystem takes 20 ms to get back to us.

It's tempting to picture two processes here. One is trying to run the converter and the other is doing the security check. In this case there's just one task. The task that called `execve()` is also the one running the BPF code. If the read has to wait, that's the task that goes to sleep.

I can still type in my editor during those 20 ms, even if the editor is running on the same CPU. The part I wanted to pin down was where execution picks up again.

## A read that hasn't returned yet

Take this line of Python.

```python
decision = os.read(r, 1)
```

`r` is the read end of a pipe. I want one byte from it. The pipe is empty and the process with the write end open hasn't written anything yet, so [the read blocks](https://man7.org/linux/man-pages/man7/pipe.7.html).

There's a convenient way to see what happens in the middle of that one line. Have the process that's supposed to write the byte look up the reader in `/proc` first. If both processes are restricted to the same CPU, can the writer catch the reader asleep?

Save this as `decision.py` on Linux. A is the child reading from the pipe. B is the parent.

~~~python
import os

cpu = min(os.sched_getaffinity(0))
os.sched_setaffinity(0, {cpu})
r, w = os.pipe()
pid = os.fork()

if pid == 0:                         # A
    os.close(w)
    print("A: waiting for a decision", flush=True)
    decision = os.read(r, 1)
    print("A: allowed" if decision == b"Y" else "A: denied", flush=True)
    os._exit(0)

os.close(r)                          # B
for _ in range(10000):
    with open(f"/proc/{pid}/status") as status:
        state = next(line for line in status if line.startswith("State:"))
    if state.split()[1] == "S":
        print("B: A is sleeping", flush=True)
        break
    os.sched_yield()
else:
    print("B: missed the sleeping state", flush=True)

print("B: sending a decision", flush=True)
os.write(w, b"N")
os.close(w)
os.waitpid(pid, 0)
~~~

~~~bash
python3 decision.py
~~~

~~~text
A: waiting for a decision
B: A is sleeping
B: sending a decision
A: denied
~~~

That's the output I got on Ubuntu under WSL2. The first line would print even if the read returned immediately. It's the second line that took a little more work to get.

Before the fork, the script picks one of the CPUs it's allowed to run on and restricts itself to that CPU. The child [inherits the same CPU affinity](https://man7.org/linux/man-pages/man2/sched_setaffinity.2.html). B then looks for an `S` in the [`State` field of `/proc/<pid>/status`](https://man7.org/linux/man-pages/man5/proc_pid_status.5.html). That's interruptible sleep. In this run B saw it while it still had the only write end of the pipe open and hadn't sent a single byte.

There's some timing involved here. B might get to `/proc` before A even calls `read`. That's why there's a loop. `sched_yield()` gives up the CPU voluntarily, though A isn't guaranteed to run next. If B prints that it missed the sleeping state, you can't tell from that run whether A slept. Even an `S` on its own doesn't tell you what a process is waiting for.

~~~text
                     CPU runs A           CPU runs B          CPU runs A
A                    read(r, 1)                               read returns N
                          |                                        ^
                          +---- asleep ---------> runnable --------+
                                                    ^
B                                         write(w, "N")
~~~

There's a small gap in the diagram between B writing the byte and A returning from `read`. B's write wakes A up. At that point A is eligible to run again. B could close its end of the pipe before the scheduler picks A.

How does Linux remember where it was in the middle of A's read? Each task has its own kernel stack. The calls that got A from the system call down to the code waiting for pipe data are still on A's stack while B runs. On x86-64 you can see Linux [save registers, save A's stack pointer and load B's](https://github.com/torvalds/linux/blob/v6.16/arch/x86/entry/entry_64.S#L177-L194) during the switch.

When Linux switches back to A, it restores the context A needs to carry on. Now the pipe has data. The kernel can finish the read and return through those calls. Back in Python, the assignment to `decision` can finally happen.

I changed `b"N"` to `b"Y"` in the write and ran it again. The first three lines stayed the same. The last line was `A: allowed`.

## Back to the converter

The pipe example needed B because somebody had to supply the byte. For the converter, the filesystem supplies the data. The code that decides what to do with it is already running in A.

Suppose the executable has an extended attribute called `user.category`. It's a name and a value stored with the file, separate from the contents you'd get by reading the executable. For this example the value is `document-tool`.

That's only 13 bytes. Why would we spend 20 ms reading 13 bytes? It depends on where the filesystem has to go looking for them. On ext4, for example, an attribute can live in a [separate block of metadata](https://github.com/torvalds/linux/blob/v6.16/fs/ext4/xattr.c#L571-L596). If that block is already in memory, the filesystem can read it there. Otherwise it may have to fetch the whole block from storage before it can give us our 13 bytes.

In Linux v6.16, [`begin_new_exec()`](https://github.com/torvalds/linux/blob/v6.16/fs/exec.c#L1095-L1113) calls `bprm_creds_from_file()` and checks its return value. If you [follow that call](https://github.com/torvalds/linux/blob/v6.16/fs/exec.c#L1582-L1596), you'll get to `security_bprm_creds_from_file()`. A BPF program attached to this Linux Security Module (LSM) hook can call `bpf_get_file_xattr()` to read the attribute.

Here's where I'd put the 20 ms wait in that sequence. The times are made up.

| Time | What's happening on CPU 0 |
|---|---|
| 0 ms | A is inside the BPF program checking the executable. |
| 1 ms | The attribute read needs I/O. A goes to sleep. |
| 8 ms | The editor handles a keystroke. |
| 21 ms | The I/O completes. A is runnable. The editor still has the CPU. |
| 22 ms | A resumes the read. The BPF program gets the value and can now check it. |

If the check denies execution at 22 ms, how much of `input.pdf` did the converter get through in the meantime?

None. We haven't even reached the converter's first instruction. All this time we've been somewhere inside the call to `execve()` that was supposed to start it.

That's what makes the check **synchronous**. You can see the dependency right there in `begin_new_exec()`. It needs the return value. The word **sleepable** tells us that the task is allowed to block while working out that value. The next time I run the same command, the filesystem might have the attribute in memory and return it straight away.

## What happens if I leave out the `.s`?

These are two ways of declaring which hook the BPF program is meant for. You'd use one of the two lines above the function.

~~~c
SEC("lsm/bprm_creds_from_file")
SEC("lsm.s/bprm_creds_from_file")
~~~

Suppose I use the first line and keep the call to `bpf_get_file_xattr()`. Even if the file attribute happens to be in memory every time I run the converter, the program can fail to load.

Linux [marks that function with `KF_SLEEPABLE`](https://github.com/torvalds/linux/blob/v6.16/fs/bpf_fs_kfuncs.c#L328-L337). It's a *kfunc*, a kernel function made available to BPF programs. The [verifier checks whether the program can sleep at the point of the call](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/verifier.c#L13655-L13662). It has to do this before it knows which file I'll run or whether reading its attributes will involve any I/O.

With the second line, libbpf finds `SEC_SLEEPABLE` in its [entry for `lsm.s`](https://github.com/torvalds/linux/blob/v6.16/tools/lib/bpf/libbpf.c#L9553-L9555). A few thousand lines earlier in the same file you can see [where that turns into `BPF_F_SLEEPABLE`](https://github.com/torvalds/linux/blob/v6.16/tools/lib/bpf/libbpf.c#L7408-L7416) in the request to load the program.

So why bother with the first spelling at all? Try applying the same change to the signal hook from the previous article. Give the program the simplest possible body, `return 0;`, and change `lsm/task_kill` to `lsm.s/task_kill`.

Now the extra `.s` is the reason the load fails. There's a [separate check on the hook itself](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/verifier.c#L23369-L23383). Search the [list of sleepable hooks](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/bpf_lsm.c#L286-L384) for `bpf_lsm_bprm_creds_from_file` and you'll find it. Search the same list for `bpf_lsm_task_kill` and you won't.

| Section | What the program does | Result of the sleepability checks |
|---|---|---|
| `lsm/bprm_creds_from_file` | Reads the attribute | Rejected at the call to the kfunc |
| `lsm.s/bprm_creds_from_file` | Reads the attribute | Passes |
| `lsm/task_kill` | Returns 0 | Passes |
| `lsm.s/task_kill` | Returns 0 | Rejected for the requested hook |

These are the results I'd expect from the v6.16 source, assuming the other checks pass. The experiment I ran was the pipe example.

## What's different about sending a signal?

If I call `kill()` instead of `execve()`, there's still a process making a system call and waiting for a permission check. To see one reason the same rules can't apply, go up a level from the permission check in [`group_send_sig_info()`](https://github.com/torvalds/linux/blob/v6.16/kernel/signal.c#L1409-L1423).

~~~c
rcu_read_lock();
ret = check_kill_permission(sig, info, p);
rcu_read_unlock();
~~~

The middle line [can call `security_task_kill()`](https://github.com/torvalds/linux/blob/v6.16/kernel/signal.c#L804-L833). That puts our BPF program between `rcu_read_lock()` and `rcu_read_unlock()`.

You can leave the implementation of RCU for another day. For this example, the one rule we need is that the code between those calls can't stop to wait for disk I/O.

RCU stands for *read-copy-update*. Say I'm following a pointer to an object and another CPU replaces that pointer. I've already got a copy of the old address. Freeing the old object immediately would leave me reading freed memory. RCU lets the updater defer freeing it until the readers that could still be using it have finished. Those two calls mark the stretch of code where I'm one of the readers.

On a kernel with preemptible RCU, the scheduler can take the CPU away from me halfway through that stretch. I'm still a reader when I get back. What I can't do is call into the filesystem and voluntarily wait for I/O there. The [comment above `rcu_read_lock()`](https://github.com/torvalds/linux/blob/v6.16/include/linux/rcupdate.h#L825-L840) spells out both cases and the limited exception for certain locks on real-time kernels.

This also explains why seeing two tasks take turns on a CPU wouldn't have been enough evidence in the Python example. A could have been ready to run the whole time and simply lost its turn.

## Would sleeping here cause a deadlock?

You'd need to know what each task is waiting for. Take a separate example involving a strict spinlock. Suppose A could go to sleep holding that lock, and the work needed to wake A up had to take the same lock.

~~~text
A holds the lock and waits for B to finish the work.
B needs the lock to finish the work.
Only A can release it.
~~~

Giving B a CPU of its own wouldn't help. It could spend all day on that CPU trying to acquire the lock. That's a deadlock. The [rule against sleeping while holding a strict spinlock](https://docs.kernel.org/6.16/locking/locktypes.html) applies even when you can't come up with a cycle like this one. The signal path above showed an RCU read-side section, so there's no need to assume a spinlock was involved there.

## A couple of things to try

Go back to the pipe example and cover up the second line of output. Could you still tell whether A slept?

The first print only tells us A reached the line before `os.read()`. B could have written the byte between that print and the read. The second line tells us B actually saw A asleep when it sampled `/proc`.

Why do we think A was waiting on the pipe? We know what A was about to do, and B still had the only write end open with the byte yet to be sent. We worked that out from the program. All we got from the state field was an `S`.

For the BPF example, start with the two rows that fail in the table. In one case you'd add `.s` and in the other you'd remove it. Try explaining why before looking back at the two verifier checks.

There's one detail about resuming a call that the pipe example makes easy to overlook. A gets back to the same line of code. If it saved a pointer to a shared buffer before it went to sleep, what will it find at that address when it gets back?
