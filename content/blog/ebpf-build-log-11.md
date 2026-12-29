---
title: "Counting in the kernel"
date: 2026-12-23T18:00:00-05:00
weight: 11
series: "ebpf-build-log"
tags: ["ebpf", "linux", "lsm", "performance"]
description: "Moving velocity counts into task storage so lost events still count, and dropping noise in the kernel by file system and executable instead of by path."
---

The velocity score counts how many files a process opens for writing, renames and deletes in five seconds. Until now the agent did that counting from the events it received, so an event lost on the way never counted. In the [benchmark from part 9](/blog/ebpf-build-log-9/), a single busy process got only 17% of its expected events into the queue. Its velocity was built from that 17%, so the score was least accurate for the loudest processes.

The hooks see the operations before the agent can lose the events, so the count belongs there. My original idea was that this would also cut traffic: count in the kernel, and only send events for processes that look suspicious. That stopped being possible once content checks and correlation existed, because each open, rename, delete and close can start one of them. Counting in the kernel keeps a dropped event from disappearing from the velocity count. Sending fewer events needed separate work, which is the second half of this post.

## Counting per process, not per thread

I already had a per-task struct in task storage, holding the executable identity and the mount note from [part 10](/blog/ebpf-build-log-10/). The counters went into the same struct, but task storage is per thread and the agent scores per process. Some ransomware encrypts with a pool of threads. Eight renames at 3 points each is 24, over the MEDIUM threshold of 20. Split over four threads, each one has 6.

So every thread counts into the entry of its thread group leader. The verifier accepts `task->group_leader` as an argument to `bpf_task_storage_get` in these hooks, and a single-threaded process is its own leader, so it needs no second lookup. Several threads can now update one entry at once, which means every change to a counter has to be atomic.

A forked child starts from zero. In my live test, a parent and its child doing five renames each stayed under the threshold separately.

## A sliding window without timestamps

In user space, the agent kept a timestamp for each operation in a circular buffer. Doing that in the kernel would mean 128 timestamps for each of the three operations, about 3 KB per process, and a scan on every event.

One counter that resets every five seconds is much smaller, but a burst that straddles the reset gets split in two and each half scores low. I used two back-to-back windows instead, the current one and the one before it, and estimated how much of the previous window is still inside the last five seconds:

```c
cur + prev * (window - elapsed) / window
```

That takes 32 bytes per process for all three counts. It's exact while everything falls in the first window, which covers all of my test scenarios. After that it assumes the previous window's operations were spread evenly, so a burst at the very end of that window is underweighted for a few seconds.

The Go side has the same integer arithmetic. Each event carries the raw counts and the window's start time, so the agent can work out the score at any later moment and get the answer the kernel would. Elapsed time is shifted right by 10 bits first (nanoseconds to roughly microseconds) so the multiplication can't overflow.

{{< detector "windows" >}}

Rolling the window over is where the threads matter. If two of them notice at once that the window has ended, and both move `cur` into `prev`, the second one overwrites the real count with an empty one. A compare-and-swap on the start time lets only one thread do the roll, and it takes each count with an atomic exchange. clang crashed on that exchange with bpf2go's default `-mcpu=v1`, which has no 32-bit atomic exchange. Building with `-mcpu=v3` fixed it. That needs Linux 5.1, and the agent already needs 6.12.

The count happens before the hook tries to reserve ring buffer space, so a full buffer no longer erases that increment. When a reserve does fail, the process's own `lost` counter goes up, and its next event carries the total. The agent can now log which process lost events and how many. During the benchmark, a benign test that writes 2,000 files lost 1,855 events in the kernel, and the log named it.

Compiler output still shouldn't look fast, so the build-artifact check had to be copied into the kernel too. The agent can't subtract events it never saw.

## The flag that marked almost everything

I also had the kernel mark a process as escalated once its velocity reached MEDIUM. The plan was to give escalated processes their own ring buffer later, so a suspect's events wouldn't be lost behind everyone else's. Before building that, I measured what the second buffer would carry:

| Workload | Events from escalated processes |
|---|---|
| Idle desktop, 60 s | 84% |
| Four benign workloads | 96.5% |
| Throughput benchmark | 99.8% |

A priority lane with 96.5% of the traffic in it isn't a priority lane. `tar`, `rm` and `bash` all escalated, and on the idle desktop it was a monitoring agent that writes constantly. Velocity alone marks nearly anything that does real I/O, and in this version the mark lasts for the life of the process. I left the second buffer unbuilt. It needs a better reason to call a process suspicious first.

## The noise filter trusted the path

The second piece of work was dropping events in the kernel that the agent would throw away anyway. Going through the existing filter for that, I found a hole in it.

The open and write hooks dropped anything whose path started with `/dev/`, `/proc/` or `/run/`. That path comes from `bpf_d_path`, which builds it from the mount the process went through, in the process's own mount namespace. In part 10 I wrote that an unprivileged user can arrange mounts in their own namespace however they like, and that a path seen from there can be made up. My own filter was trusting exactly that kind of path. I tested it with an encryptor whose files appeared to sit in one of the ignored directories. The agent logged nothing and didn't stop it. The same encryptor on the normal path was contained in 0.07 seconds.

A mount can change a file's path, but it can't change which file system the file is on. The hooks now read the device number from the file's superblock and look it up in a map of noisy file systems, which the agent fills from the host's mount table and updates whenever a mount changes. Choosing what goes in the map took two rules:

- Every host mount of the file system has to be under `/dev`, `/proc`, `/sys` or `/run`. Otherwise, bind-mounting the root file system somewhere under `/run` would turn every write on the disk into noise.
- It has to be a virtual file system such as tmpfs. USB disks are mounted under `/run/media`, and the old filter had been ignoring writes to them the whole time. A test on a mounted disk caught that one.

A container's own procfs isn't in the host's table, so a few pseudo file systems are matched by type as well. Character devices like `/dev/null` are dropped wherever they are, since they have no content to check.

Two other checks had the same weakness. The build-artifact check now uses the name stored in the dentry, and the ransom-note check counts directories by inode instead of by path. After the change, the hidden encryptor was contained after two files.

## Letting the kernel skip trusted programs

The agent ignores opens and writes from allowlisted executables, such as browsers and git, but the kernel was still building a 1 KB event for each one and sending it up to be discarded. Now, once the agent has verified a binary, it puts the device and inode in a kernel map, and the hooks drop those events before resolving a path or reserving space. Renames and deletes still go out, because the agent scores those for every process.

The risk is a map entry outliving the binary it was approved for. If the file is rewritten, the new contents would inherit the trust, and the agent might never find out, because the events that would tell it are the ones being dropped. So the kernel removes the entry itself, as soon as anything opens that file for writing. Linux refuses to open a running executable for writing, so the rewrite has to come before the next process that would have been skipped. The agent also re-checks the file right after adding it, in case it changed while being verified.

I ran the same workloads on the build before this change and the build after it, and counted events sent to user space:

| Workload | Before | After |
|---|---|---|
| git clone, gc and checkouts, 3 times | 2,692 | 1,039 (61% fewer) |
| 5 headless Chromium sessions | 23,829 | 3,221 (86% fewer) |
| gzip, xz and cp (not allowlisted) | 282 | 309 |
| Idle desktop, 60 s | 262 | 338 |

The last two rows are background activity on a desktop VM, and I don't read anything into them. What Chromium still sends is mostly its own renames and deletes, plus the `rm` that cleans up its profile.

## Where that leaves it

All four attack simulations were still contained, with no false positives on the four benign workloads. On the 1,000-file outbreak, 999 files survived. That was one run of each, so it's a check that nothing broke, and the full benchmark comes later.

Events grew again, from 1,112 to 1,160 bytes, for the counts, the lost total and the parent directory's inode. A busy process that isn't on the allowlist still sends everything it did before, so it can still fill the ring buffer. The kernel still counts its operations when that happens, but any content check that depended on a lost event doesn't run.

The count is also still for one process at a time. Work spread over child processes is scored as several quiet processes instead of one loud one, and that's what I want to fix next.

## Code for this post

[Velocity counters](https://github.com/VandanBhuva/ebpf-malware-monitor/commit/da29a4171d398dd22dc76cc23633345b771c5499) · [Noise filter](https://github.com/VandanBhuva/ebpf-malware-monitor/blob/699bf296885a1e58cfe4050492cf489e0608867f/src/user/noise.go) · [Filter tests](https://github.com/VandanBhuva/ebpf-malware-monitor/blob/699bf296885a1e58cfe4050492cf489e0608867f/src/user/noise_test.go)

[Build log and reading guide](/series/ebpf-build-log/)
