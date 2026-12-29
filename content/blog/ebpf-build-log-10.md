---
title: "Back to the path problem: walking the dentry tree"
date: 2026-12-02T12:00:00-05:00
weight: 10
series: "ebpf-build-log"
tags: ["ebpf", "linux", "vfs", "lsm"]
description: "Walking the dentry tree inside the LSM hooks, placing the result with mountinfo, and taking the mount from the path hooks so bind mounts and containers come out the way the process saw them."
---

With the first round of fixes measured, I went back to the problem from [part 4](/blog/ebpf-build-log-4/): rename, link and unlink events only carried a file name, and the agent guessed the directory from the process's working directory. That guess was wrong far more often than I'd assumed. Every one of my test scripts works on absolute `/tmp` paths from a different working directory, so every rename and delete they made was logged in the wrong place. A cross-directory `mv ~/a/b/x ~/c/x` came out as `<cwd>/x -> <cwd>/x`, because the old name was a bare file name too.

This post covers three pieces of work: walking the dentry tree in the kernel, placing that walk in the mount tree from user space, and then finding out which mount the process actually went through.

## How it kept showing up

Over the month before this, the path problem turned up as three different bugs, each of which first looked like something else:

- The temp-file churn false positive. I blamed it on scoring. It was a stale write record that never moved to the file's new name, because the rename event had the wrong directory.
- The agent killing my desktop session. gnome-shell wrote a temp file and deleted it, and with the delete placed in the wrong directory, the delete matched a different write.
- Log lines naming the wrong directory, which matters to whoever reads the alert.

I'd fixed the first two in other ways: correlation needs a write that was judged encrypted, and the desktop session is protected. The paths themselves were still wrong, and a wrong path still counted toward detection. A ransom note renamed into three directories from one working directory counted as one directory.

## What BpfJailer's code showed me

[BpfJailer is open source](https://github.com/facebookincubator/bpfjailer) now, and reading how it resolves paths answered most of what I asked in part 4. Two ideas carried over to my design.

First, the walk happens in the kernel, inside the hook. Rebuilding a path later, in user space, races with the file system changing underneath you. Walking the dentries inside the hook lets me record the names much earlier. An ancestor can still move while I walk, so I check for that below.

Second, which view of the file system a path is reported in matters. On a machine that permits unprivileged user namespaces, a user can create their own user and mount namespace and arrange mounts however they want, so the path a process sees can be made up. BpfJailer resolves paths as they look from the host's mount namespace, which an unprivileged user can't rearrange.

## Walking the dentries

`bpf_d_path` takes a `struct path`, which is a dentry plus the mount it was reached through. The inode hooks (`inode_rename`, `inode_link`, `inode_unlink`) only get dentries. As I found in part 4, the mount isn't passed down that far, so there's nothing to hand `bpf_d_path` there. The path hooks (`path_rename`, `path_link`, `path_unlink`) do get a `struct path`, so they can tell me which mount the process used. They just don't see every operation. They run from the syscalls, and kernel code that calls `vfs_rename` or `vfs_unlink` directly, like overlayfs updating its upper layer, only reaches the inode hooks. So the walk is mine to write: start at the dentry, read its name, move to `d_parent`, and stop when a dentry is its own parent, which means I've reached the root of the file system.

Where to put the names was the first real decision. The SysArmor talk builds them in a per-CPU scratch buffer. I'd already rejected per-CPU scratch in [part 6](/blog/ebpf-build-log-6/), because these LSM hooks are preemptible (only migration is disabled), so another hook on the same CPU can run in the middle of the walk and overwrite the buffer. I'd planned one slot per nesting level to get around that, but there was a simpler answer: write the names straight into the ring buffer record I've already reserved. That memory belongs to this invocation and nothing else, and there's no copy at the end. The walk also runs after the noise filter has already decided on the file name, so a filtered event skips the walk.

The layout is leaf first, each name NUL-terminated, plus a count of names. SysArmor's design records an offset for each name; I didn't need one, because a file name can't contain `/` or NUL, so the terminators are unambiguous. Putting the leaf first had a nice side effect: reading the buffer as a plain C string still gives the file name, so the ransom-note check, the build-artifact check and my test harness all kept working without changes.

The verifier shaped the buffer more than anything else. Every `bpf_probe_read_kernel_str(buf + off, 256, ...)` needs its bounds proven statically, and the verifier doesn't connect `off` to the sizes I computed from earlier reads. So a name can only start at an offset where 256 more bytes still fit. With a 256-byte buffer that allows exactly one name, so both name fields grew to 512 bytes. Any path up to 256 bytes fits, the same limit `bpf_d_path` has for opens, and longer ones fit when their topmost name starts in the first half. The event went from 592 to 1,104 bytes, and I doubled the ring buffer to 2 MB to hold the same number of events.

The loop is a plain bounded `for` with 33 passes: 32 names, plus one more to see whether the last parent is the root. The verifier has accepted bounded loops since 5.3. A bounded loop let me keep the ring buffer pointer in the hook instead of passing it into a callback. If the walk hits 32 names before the root, the event is marked `partial` and keeps the 32 names nearest the file. One surprise: once the event passed 1 KB, clang wouldn't inline the memset that zeroes it, and when I split it in two, LLVM merged the halves straight back. An empty `asm volatile` barrier between them keeps them apart.

I walk both names on a rename or link, not just the new one. The old name's directory was just as unknown, and the cost is one more bounded loop.

### Detecting a rename during the walk

My plan was to re-check `d_parent` after the walk to catch a rename that happened while I was reading. Looking closer, that check could never fire: in these hooks the starting dentry's parent directory is locked, so it's the ancestors above it that can move. I used the check `d_path` itself uses instead. The kernel's `rename_lock` is a seqlock, and its sequence number changes whenever any dentry is moved anywhere. I read it before and after the walks, and if it was odd at the start or changed by the end, the event is marked `raced`. A rename on the other side of the machine can flag a perfectly good walk. I treat the flag as a reason to doubt the result. Declaring the symbol took one try too many: cilium/ebpf only accepts it as `extern void rename_lock __ksym`, and `const void` failed to load.

In a stress test, one thread renamed an ancestor directory in a tight loop while another created and deleted files under it. 1 of 2,510 deletes came back `raced`, and all 18,084 renames were `ok`. On the root file system, cross-directory renames, links and deletes now logged their full paths, old and new.

## Placing the walk in the mount tree

The walk stops at the root of a file system, not the root of the system. On the root file system that's the absolute path, but `/tmp` is a tmpfs on my machine, so a walk there gave `/p21test/x.txt`, relative to the tmpfs. To turn that into a real path, user space needs to know where that file system is mounted.

`/proc/<pid>/mountinfo` has what I need for each mount: its device number, the root of the mount within its file system, and its mountpoint. A name is placed by matching its device, then finding a mount whose root is a prefix of the name. I read init's mountinfo, not the agent's own, so the agent gets the host's view even when it runs in a container that shares the host's PID namespace.

When several mounts could hold the same file (a bind mount, the same tmpfs mounted twice), the inode hook can't tell which one the process used, so I pick the shortest root first and then the lowest mount ID. That means the file system's own mount wins over a bind mount of one of its directories, and the first mount wins over a later duplicate.

Keeping the table current took some thought. Re-reading mountinfo for every rename and delete means parsing around 100 lines each time, and a timer leaves the table stale between ticks. `findmnt --poll` and systemd use a better approach: `poll()` on an open mountinfo file returns `POLLPRI` whenever something is mounted or unmounted in that namespace. On top of that, a lookup that misses triggers one re-read, at most once a second, for a file renamed on a brand new mount before the watcher has caught up.

The working-directory fallback is gone completely. When a name can't be placed, the event says so: `partial` and `unavailable` from the kernel as before, and a new `no_mount` status when no mount in the host's namespace shows that file system (a container's private tmpfs, for example). Those events keep their relative path, without a leading `/` so it can't pass for an absolute one, and the device number goes into the log line, so device plus relative path still identifies the file.

{{< detector "paths" >}}

### The bug only load could find

The first version of the mount watcher opened mountinfo with Go's `os.Open`. A disk mounted after the agent started kept coming back `no_mount`, even though the watcher worked fine in testing. The cause turned out to be how Go handles files. `os.Open` registers anything pollable with the Go runtime's own epoll, and the kernel's mountinfo poll clears its "changed" flag for whichever poller looks first. In a busy agent the runtime's epoll got there first every time, so my `poll()` call never returned. With nothing else running, the watcher swapped in the new table half a second after a mount, so the race only showed up under load. Opening the file as a raw descriptor with `unix.Open` keeps the runtime out of it. After the fix, the disk's rename came out as `/run/media/vandan/p22test/docs/p22case8.txt`.

## Which mount did the process use?

That still left two cases wrong. A file renamed through a bind mount was reported under the file system's own mount, not the path the process used. And a file on a mount that only a private namespace had came back `no_mount`. Both come from the same limit: a dentry belongs to a file system, not to a mount, so the inode hooks can't know.

The syscall does know, though. `security_path_rename`, `security_path_link` and `security_path_unlink` run earlier in the same syscalls, and they get a `struct path`, whose `vfsmount` is the mount the process went through. These hooks need `CONFIG_SECURITY_PATH`, which my kernel has because AppArmor uses it.

So the path hook records the mount and the inode hook picks it up. The path hook writes the mount ID and the mount's namespace number into task storage, along with the dentries it was called with. I made that part of the existing per-task struct that holds the executable identity instead of adding a second map, so it's still one lookup per hook. The namespace has to be the mount's, not the task's, because that's the namespace whose mountinfo lists the mount. When a process forks, the child copies only the executable identity, never a leftover note.

Matching the note to the right inode hook call was trickier than it looked, for two reasons:

- `RENAME_EXCHANGE` (swapping two files atomically) calls `inode_rename` twice, the first time with the two sides swapped. If the first call cleared the note, the second would lose it.
- overlayfs calls the inode hooks a second time for its upper layer, with no path hook in between.

Storing the dentries handles both cases. The same pair takes the note and clears it, a swapped pair takes it and leaves it for the second call, and anything else clears it. overlayfs's upper-layer call has different dentries, so it gets no mount and falls back to the device lookup. If a syscall fails between the two hooks, the next inode hook clears its note.

In user space, a mount ID is placed with `/proc/<event pid>/mountinfo`, checking the process's mount namespace before and after the read so I know the table really belongs to that namespace. If the process has already exited, which an `rm` usually has by the time the agent reaches its event, the agent looks through `/proc` for any other process in the same namespace.

### Namespace numbers get reused

Testing found one more bug here. Three of my test cases each create a namespace with `unshare -rm`, and in one run they got namespace numbers 4026532365, 4026532365 and 4026532366. The kernel frees a namespace's number when the namespace goes away and hands it out again. A cache keyed only by that number could place a new namespace's mount IDs using a dead one's table.

The fix is to trust a cached table only while the process it was read through is still in that namespace, since a live namespace's number can only be its own. My first version waited a second before re-reading when that process had gone. That sent an `rm` straight to the fallback right after its `mv` had resolved, because the table had been read through the `mv`, which had already exited. Now the table is re-read immediately.

After that, a rename through a bind mount was logged at the bind mount's path, a private tmpfs got its real path inside the namespace, and an overlayfs rename showed up under `merged/` with the namespace number, plus a second event for the upper layer placed by device. systemd-udevd runs in its own mount namespace, so its renames under `/run/udev` now carry the namespace too.

## What it cost, and what's left

The biggest cost is size. Every event is now 1,112 bytes, opens included, and opens are most of the traffic. My synthetic rename flood (thousands of renames a second) overflowed both the ring buffer and the event queue. Variable-size records would avoid sending 1 KB of name buffers with every open, but that changes decoding for every event type, so I'm leaving it for the performance work. It all gets measured against the same baseline as everything else.

There are also some smaller gaps:

- The guaranteed path length is 256 bytes, not 511, because a name can only start in the first half of the buffer.
- `raced` can be a false alarm, since any rename anywhere on the system bumps `rename_lock`. Retrying the walk, the way `d_path` does, would turn most of them into `ok`.
- overlayfs still logs every rename and delete twice, once for the merged view and once for the upper layer, so a container's renames count twice for velocity.
- If every process in a namespace has exited before the agent reads the event, it falls back to the file system's own path or `no_mount`. A container's processes usually outlive one operation, but a one-shot `unshare` doesn't.
- btrfs subvolumes are untested. Their dentries may stop at the subvolume root, which isn't the root mountinfo lists.
- The agent now needs `CONFIG_SECURITY_PATH`. Every kernel that runs AppArmor or TOMOYO has it.

Rename, link and delete events now carry the path the process actually used, or say plainly why they can't. Next is moving more of the processing into the kernel, so fewer of these 1 KB events have to reach user space at all.

## Code for this post

[Dentry walk](https://github.com/VandanBhuva/ebpf-malware-monitor/commit/cadd2252fa2fca899481e11fdbde8bb4ee3b1d52) · [Mount table](https://github.com/VandanBhuva/ebpf-malware-monitor/blob/ed16d04285277ce727b34c53c02351b53c06b82f/src/user/mounts.go) · [Mount lookup tests](https://github.com/VandanBhuva/ebpf-malware-monitor/blob/e8f348c2b5b04495c3c3427fb46361575a15c90f/src/user/mounts_test.go)

[Build log and reading guide](/series/ebpf-build-log/)

## Resources

- BpfJailer: eBPF based Mandatory Access Control, Linux Plumbers 2025: [talk page](https://lpc.events/event/19/contributions/2159/), [video](https://www.youtube.com/watch?v=o78vnXfih8E), [slides](https://lpc.events/event/19/contributions/2159/attachments/1833/3929/BpfJailer%20LPC%202025.pdf)
- SysArmor: Meta's eBPF Security Detection and Enforcement Tool, Linux Plumbers 2023: [talk page](https://lpc.events/event/17/contributions/1602/), [video](https://youtu.be/voQMOQ1a7QM?t=22892), [slides](https://lpc.events/event/17/contributions/1602/attachments/1231/2508/SysArmor%20LPC%202023.pdf)
- [BpfJailer source code](https://github.com/facebookincubator/bpfjailer)
