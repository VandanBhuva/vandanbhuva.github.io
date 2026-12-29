---
title: "One process is the wrong unit"
date: 2026-12-28T12:00:00-05:00
weight: 12
series: "ebpf-build-log"
tags: ["ebpf", "linux", "lsm", "detection"]
description: "Recording who started a process, scoring and containing a whole process tree instead of single processes, and tagging alerts with the ATT&CK technique their score actually shows."
---

At the end of [part 11](/blog/ebpf-build-log-11/) every score in the agent still belonged to one process. That is easy to beat. Before changing anything, I wrote five splitting scenarios as tests that were expected to fail: a child process per file, one process writing while another deletes, one writing while another renames, ransom notes dropped by one child and encryption done by another, and a small pool of workers that each rename a couple of files to a ransomware extension. None of the five was contained. Spreading the work across children kept each process well under the threshold, even though the combined behavior was exactly what the agent exists to catch.

Fixing that took three pieces of work. The agent first had to know who started each process. Then it had to treat the processes of one attack as a group, and containing that group without taking out the user's shell was the hard part. The last piece was small: telling whoever reads an alert which ATT&CK technique it shows.

## Knowing who started a process

An alert used to say which binary encrypted the files. It didn't say what launched that binary, which user it ran as, or which service or container it lived in. The agent did report a `parent_pid`, but it read it from `/proc/<pid>/status`, and that is the wrong place to look in the one case where the answer matters. When a dropper forks a payload and exits, the kernel reparents the payload, and `/proc` then names whoever adopted it: init, or the session's systemd. The alert blamed systemd for something systemd never did.

So the creator gets recorded when the child is created. The `task_alloc` hook already copies the executable identity from parent to child, and it now also notes the parent's PID and start time in the child's task storage. The start time is there so a reused PID can't pass for the real parent. That entry survives the parent exiting and the child calling exec.

A parent's PID is only half of a chain, though. To show the grandparent when the parent is already dead, the agent needs something to ask. I added a small kernel map, `lineages`, that keeps what each process was the last time it forked: its executable, its own parent, and its start time. Every possible ancestor forked at some point, so every ancestor has an entry. The child itself can't be stored at `task_alloc`, because its PID and start time don't exist yet at that point. The entry written there is the parent's own.

Two details came from watching it run live. My first version took the parent's path from `/proc/<ppid>/exe`, and the exited shell came out as a bare `dev 8:2 inode 3146232`. A second map, `exe_paths`, now keeps the path each binary was first exec'd by. That path is the exec'ing process's own view, so the agent only uses it if a `stat` of it lands on the same inode. For the cgroup, `/proc/<pid>/cgroup` needs a live process, so the kernel sends the cgroup ID and the agent turns it into a path with `open_by_handle_at`. The user ID is the real UID in the initial user namespace, which means "root" inside `unshare -r` shows up as the actual user.

All of this goes on alerts only. Putting it on every INFO line would repeat the same four fields thousands of times. The event grew from 1,160 to 1,200 bytes.

In the live test, all five alerts had a parent executable, a UID and a cgroup, and the chain for one of them ran from the exited shell up to PID 1, nine processes in all:

```
{"exe": "/usr/bin/python3.14", "parent_pid": "3264", "parent_exe": "/usr/bin/dash", "uid": 1000, ...}
    {"pid": 11532, "comm": "sh", "exe": "/usr/bin/dash", "uid": 1000, "exited": true}
    {"pid": 11530, "comm": "python3", "exe": "/usr/bin/python3.14", "uid": 1000}
    ... {"pid": 1, "comm": "systemd", "exe": "/usr/lib/systemd/systemd", "uid": 0}
```

`parent_pid` is the session's systemd, which adopted the process. `parent_exe` is the shell that really started it. Both maps are LRU, so a fork storm can push an ancestor out, and the chain then ends at a bare PID.

## Scoring the tree

Knowing the lineage is useful on its own, but the real reason for it was the next step: giving every process a tree root, inherited at fork, and scoring the tree as well as the process.

The question that took longest was where a tree starts. Taking the root as the first process in a session or process group doesn't work, because `setsid` is free and any child can call it. Taking any launcher binary as a root doesn't work either, since a copy of a launcher run by an attacker (even `LD_PRELOAD=x.so /usr/lib/systemd/systemd`) would hand out fresh roots. What I settled on is that a tree starts at each child of a launcher: systemd, sshd, cron, the desktop shell and terminals, recognized by a root-owned executable. It only counts if launchers go all the way up from init. Running a launcher yourself, or calling `setsid`, doesn't start a new tree, because the chain from init is broken or the parent isn't a launcher. The kernel keeps the list of launchers, and the agent refreshes it every minute.

Each event now carries the tree root's PID and start time, and the agent scores everything twice, once for the process and once for the tree. The tree needed three adjustments.

Velocity is capped lower for a tree. My first version summed velocity per root in the kernel. It looked right until I put a build in the same shell as a shredder: one shredded file at the full per-process cap, next to a compile, pushed the tree far past a level that should need a lot more. Processes in a tree can be unrelated, so I capped a tree's velocity at 10 instead of 30. That needed no kernel counter at all, and it still lets two encrypted files cross the line while one doesn't.

Everyone in a tree shares a worker. Events are routed by the tree root instead of by the PID, so the decoy children and the encryptor are scored in the same place with no locks. The cost is fairness. A flooding child could delay its siblings, so the worker's queue keeps arrival order for a process with up to 256 events waiting and moves the rest of its events to a separate queue that is served every other turn. I tried round-robin per PID first and dropped it, because it reorders a writer and its sibling deleter, and the correlation depends on that order. When a delete still overtakes the write it belongs to, the pair is matched afterwards, when the verdict arrives.

Files are matched by device and inode. The correlator is keyed by the tree, and a file the child wrote is the same file the sibling deleted, even under a different name.

## Containing the right thing

Detection was the easier half. Once a tree reaches CRITICAL, something has to be killed, and the candidates are all bad:

- The whole tree is often the user's login shell, with their editor and everything else in it.
- Only the process that crossed the threshold doesn't work, because the parent forks the next one.
- The lowest common ancestor of the processes that actually brought evidence works. That means the processes that contributed more than plain velocity: encrypted content, a destroyed original, renames to a ransomware extension, ransom notes. Everything below that ancestor is frozen and killed. The attacker's script goes, and the shell it was typed into stays.

{{< detector "tree" >}}

To find the members, I first looked at parents in `/proc`, which points orphans at systemd. The agent now runs an `iter/task` program that prints each task's creator from task storage, and fills in the exited processes in between from `lineages`.

The test on real processes found two bugs that the unit tests missed. The freeze loop stopped as soon as everything it had listed was already gone, so children that forked in the meantime were never listed. And once a branch was contained, nobody looked at it again, so a chain of orphans created with `setsid` encrypted all 200 files of the test directory before anything happened. The freeze now retries, and a function called `pursue` contains any survivor it sees afterwards.

Results, with 1,000 files in each case:

| Scenario | Files left unencrypted |
|---|---|
| Single process (the control) | 951 |
| Child per file | 993 |
| Writer and deleter | 813 |
| Writer and renamer | 786 |
| Worker pool | 992 |
| Decoy children | 989 |
| Orphans via `setsid` | 997 |

The writer and renamer are the case I'd look at first. The agent stopped them, but 214 files were already encrypted. Counting that as one success gives it the same weight as the child-per-file run, where I lost seven.

All five splitting scenarios from the beginning were contained, at event counts of 7, 7, 7, 12 and 3. The shell and an unrelated bystander survived every time, and the twelve gzips, the sixty-compiler build and the backup with a tidy-up that I use as benign trees were left alone. ## The limit I couldn't close

The `setsid` result doesn't make the tree airtight. A worker started through `systemd-run --user`, cron, or a D-Bus activated service is a child of that launcher. By my own rule that makes it the start of a tree. Ransomware that starts one such process per file never accumulates a score, because each process is alone in its tree.

I didn't add a per-user total to patch this, because it would fire on everything a desktop does in the background. For now it's listed under Known Limitations in the README. There are smaller ones too. Containing one process resets that tree's evidence, so an attacker can sacrifice decoys. A launcher started from a shell, such as `code .`, belongs to that shell's tree, and so does everything running in it. And one tree is one worker, so a parallel workload under one parent no longer spreads over several.

## Tagging the alert with what it shows

The last piece was the smallest. A SIEM groups and routes alerts by ATT&CK technique, and ours had no tag. Labeling every alert T1486 ("Data Encrypted for Impact") would have been simple, and it would have been wrong: most MEDIUM alerts are velocity alone, a build or a package install. Tagging those as encryption would teach whoever reads them to ignore the tag.

So the technique follows the evidence in the score: encrypted content, a destroyed original, renames to a ransomware extension, or scored ransom notes. Velocity alone doesn't count as evidence. Backup deletion (T1490) and plain data destruction (T1485) are left out on purpose, because nothing in the agent detects either. An alert now carries `technique_id`, `technique_name` and `tactic_id`.

In the live run, all four containment alerts and all four snapshots were tagged, and so were five entropy alerts and one write-and-delete correlation. Of 396 alerts with no evidence in their score, none was tagged, and no INFO line got one:

```
4 ('containment_started', 'T1486', evidence True)      221 ('file_delete', None, False)
29 ('file_write', 'T1486', True)                       123 ('file_write', None, False)
```

## Where that leaves it

The detect run of the four attack simulations contained all four, with no false positive on the four benign workloads. In the 1,000-file outbreak, 928 files survived, inside the 911 to 999 range that single runs have given before. Events are now 1,216 bytes.

What I haven't done is time any of this. Every task since part 10 added work inside a syscall: a dentry walk, an atomic counter, a lineage update on every fork, a lookup on every open. I've checked each against the attack tests, but none of it has been timed. That is next.

## Code for this post

[Process ancestry](https://github.com/VandanBhuva/ebpf-malware-monitor/commit/3623ab53c1b4d05f864465e44ee5150b0834b89f) · [Tree scoring](https://github.com/VandanBhuva/ebpf-malware-monitor/blob/6712eabe01d2efdb3c50caae3d284e6e20c39b5a/src/user/tree.go) · [Split workload tests](https://github.com/VandanBhuva/ebpf-malware-monitor/blob/6712eabe01d2efdb3c50caae3d284e6e20c39b5a/src/user/split_test.go) · [Alert tags](https://github.com/VandanBhuva/ebpf-malware-monitor/commit/c657577c2fb6b2e056283fa5a08098923588af77)

[Build log and reading guide](/series/ebpf-build-log/)
