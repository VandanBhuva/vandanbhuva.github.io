---
title: "What actually is a Linux process?"
date: 2026-07-20T12:00:00-04:00
weight: 1
series: "linux-internals"
tags: ["linux", "processes", "kernel"]
description: "Run sleep twice, terminate one copy and see what Linux remembers about a process while it's asleep."
---

If you asked me what a process was, I'd have said “a program that's running.” Then I'd have used the same word to tell you I had two copies of `sleep` running, even though neither of them was doing anything.

So what does Linux keep around for those 60 seconds?

I ran the same command twice in Bash. If you're following along, paste the whole block into an interactive Bash shell on Linux. The `&` runs each command in the background. In Bash, `$!` gives me the PID of the last job I started in the background. I'll need both PIDs, so I save each one as I go.

```bash
sleep 60 & first=$!
sleep 60 & second=$!
echo $$
ps -o pid,ppid,state,args -p "$first,$second"
readlink /proc/$first/exe /proc/$second/exe
```

Here's the output from a run on Ubuntu under WSL2, leaving out Bash's job notifications. Your numbers and the path to `sleep` will probably differ.

```text
441
    PID    PPID S COMMAND
    448     441 S sleep 60
    449     441 S sleep 60
/usr/lib/cargo/bin/coreutils/sleep
/usr/lib/cargo/bin/coreutils/sleep
```

The first number, 441, is Bash's PID. Both rows have 441 under `PPID` because Bash started both processes. Their own PIDs are 448 and 449.

I included `readlink` because two programs can have the same name. The link at `/proc/<pid>/exe` points to the executable for that process. In this run, both links took me to the same file.

Now kill the first one. Run this in the same shell before the minute is up. If the jobs have finished, start over with the first block.

```bash
kill "$first"
wait "$first"
ps -o pid,ppid,state,args -p "$first,$second"
```

With no signal specified, `kill` sends `SIGTERM`. I used `wait` so the first job would be gone by the time I ran `ps` again. Bash may print a `Terminated` message too.

```text
    PID    PPID S COMMAND
    449     441 S sleep 60
```

I asked for both PIDs and got back just 449. It's still asleep. You can let it finish on its own.

## One executable, two processes

I could have passed 5 to the first copy and 60 to the second. The executable on disk would be identical either way. To find out which one was supposed to finish first, you'd look at the arguments in those two rows of `ps`.

That's the distinction I find useful. The **program** supplies the instructions and data in the executable. Each time Bash starts `sleep`, we get a **process** with its own arguments, memory and place in the execution of those instructions.

For the original run, the picture looks like this.

```text
                 Bash (PID 441)
                  /           \
          PID 448               PID 449
          own stack             own stack
          own registers         own registers
                  \           /
               same executable
```

Each copy of `sleep` has its own virtual address space. Say a local variable lives on the stack. Changing it in 448 leaves the value in 449 alone. Linux can still share the physical pages holding the read-only instructions, and both processes can have file descriptors pointing to the same terminal.

## Two meanings of state

When I first tried to describe the state of a process, I listed whether it was running, ready or blocked. Then I started listing registers, the address of its stack and even its parent PID.

Go back to the `S` next to 449. It stands for interruptible sleep. It tells me 449 was waiting when I ran `ps`. It tells me nothing about what was in its registers.

The first part of my answer was about **scheduling state**. For this example, three states are enough.

| State | What's happening? |
|---|---|
| Running | A CPU is executing the task's instructions. |
| Ready | The task could run as soon as a CPU is available to it. |
| Blocked | The task is waiting for something to happen before it can run again. |

Linux has a few more states, and `ps` groups some of them together. For instance, `R` can mean running or ready.

The registers and memory I listed are part of the process's **machine state**. Take the program counter and stack pointer. One tells the CPU which instruction to execute next. The other points to the top of the current stack. If all Linux remembered about 449 was that it had been asleep, how would it know where to resume?

That still leaves the parent PID. Bash being the parent is a relationship Linux keeps track of, and we can actually find it in the kernel source.

## Finding Bash from 449

The term I came across in operating systems textbooks was **process control block** (PCB), the record the OS keeps for a process. In Linux, a good starting point is [`struct task_struct`](https://github.com/torvalds/linux/blob/v6.16/include/linux/sched.h#L812). Linux calls a unit of execution it can schedule a *task*. Each of the two single-threaded processes here has one.

Open that link and search for `real_parent`. Its type is a pointer to another `task_struct`. If you started at the one for 449 and followed that pointer, you'd end up at Bash. That's where the 441 in our example comes from.

Here are the four fields I'd pick out of the Linux 6.16 definition on a first read.

| Field | What it tells us about 449 |
|---|---|
| `real_parent` | Points to the task for Bash, whose PID we saw under `PPID`. |
| `mm` | Points to the description of 449's virtual address space. |
| `files` | Leads to its table of open file descriptors. |
| `__state` | Holds information about whether the task can run or is waiting. |

Even in this short list, three of the four fields are pointers. The kernel can get to 449's memory information through `mm` without storing the contents of its stack in `task_struct`.

## Who got the CPU while 449 was asleep?

Well, `ps` had to run to tell us that 449 was asleep.

Imagine there's only one CPU available. While 449 is blocked, it doesn't need a turn on that CPU. Even when several tasks are ready, Linux can let each run for a while. That's **time sharing**.

There's a detail I glossed over when I drew “own registers” under each PID. On that one CPU, the next task needs to use the very same registers. Linux saves enough of the outgoing task's execution context to resume it later and restores the incoming task's context. That's a **context switch**. There's no need to copy the whole address space each time.

If we let 449 finish, its trip through those three states might look like this.

```text
Running  →  Blocked  →  Ready  →  Running
         asks to     minute    gets CPU
         sleep       elapses   time again
```

The minute ends at the second arrow. It might take a little longer for 449 to get CPU time again and exit.

As for 448, we cut its wait short. The argument to `kill` was the PID we'd saved in `first`. That's why it mattered that we saved `$!` twice. Had we used `kill "$!"` after starting both jobs, we'd have picked 449.

## Quick revision

1. If both processes have the same executable and parent, how did Bash tell them apart?
2. Can the `S` in `ps` tell you which instruction a process will resume at?
3. If the minute is up, is 449 necessarily back on a CPU?

**Answers.** Bash saved a different PID for each job. The state letter describes the wait, while the saved execution context lets the task resume. And a task can be ready before it gets CPU time.

## Try it with two different times

This time, let both jobs finish on their own. Before you run the block, predict which rows you'll see in `ps`.

```bash
sleep 2 & short=$!
sleep 5 & long=$!
wait "$short"
ps -o pid,ppid,state,args -p "$short,$long"
wait "$long"
```

The first run gave me one row for `sleep 5`. Try swapping the 2 and the 5 and leaving everything else alone, including the variable names. On the second run, `ps` printed just the column headings.

It's easy to read `wait "$short"` as “wait for the shorter job.” Bash only sees a PID. After the swap, `short` held the PID of the five-second job. By the time it finished, the two-second job was gone too.

## Resources

- [Chapter 4 of Operating Systems: Three Easy Pieces](https://pages.cs.wisc.edu/~remzi/OSTEP/cpu-intro.pdf) covers machine state, time sharing and the three-state model.
- [The Linux proc filesystem](https://docs.kernel.org/6.16/filesystems/proc.html) describes the entries under `/proc/<pid>`, including `exe`. Run `man ps` and search for “PROCESS STATE CODES” to decode the letters.
- [Linux 6.16 task structure](https://github.com/torvalds/linux/blob/v6.16/include/linux/sched.h#L812) contains the fields above. Try finding `real_parent` first.
- In Bash, run `help wait` and `help kill` for the built-in commands. The “Special Parameters” section of `man bash` covers `$!` and `$$`.
