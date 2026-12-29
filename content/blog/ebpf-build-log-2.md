---
title: "Why I moved from tracepoints to LSM hooks"
date: 2026-07-24T18:00:00-04:00
weight: 2
series: "ebpf-build-log"
tags: ["ebpf", "linux", "lsm", "edr"]
description: "Why syscall tracepoints and kprobes weren't a safe base for a security tool, and what BPF LSM hooks give you instead."
---


## Why tracepoints weren't enough

Tracepoints were fine for watching, but the more I read about how security tools use eBPF, the less they looked like the right base. Three things bothered me.

A syscall tracepoint sees the arguments the way the program passed them, including a pointer to a path in user memory. A malicious process can change that memory after my probe reads it and before the kernel uses it. That's a time-of-check to time-of-use (TOCTOU) race, and it means the path I logged might not be the file that was actually touched.

Syscalls also aren't the only way into a file operation. `openat2` and io_uring reach the same kernel code without going through the syscall I was hooking.

And a tracepoint can only observe. If I ever wanted to block an operation instead of reacting to it, I'd need a hook that can return an error.

I'd planned to use kprobes on internal kernel functions for some of this, but decided against it. Those functions have no stable interface and can change between kernel versions, which is a bad property for something meant to run on many machines.

## LSM hooks

So I moved to BPF LSM hooks: `file_open`, `inode_rename` and `inode_unlink`. The Linux Security Module hooks are the points where the kernel asks "should this be allowed?" They run inside the VFS after the kernel has copied the arguments in and resolved them to its own objects (a `struct file`, a dentry, an inode). For a rename I can now look at the dentries the kernel is working with. I no longer have to trust that the name I copied from user memory is still the one the kernel will read.

Different syscall paths can also reach the same hook. I still have to check which operations each hook covers. And a hook that can deny an operation gives me the option of blocking it later. In this version mine all return zero.

I checked `/sys/kernel/security/lsm` at startup to see whether BPF LSM was active. I also used CO-RE so the loader can adjust field offsets using the target kernel's type information. The target still needs the hooks and helpers I use.

For `file_open`, I only wanted opens with write access. The first filters checked names, including the parent directory's name, to cut down on traffic to Go. Opening a file for writing tells me what the process *can* do. I still don't know whether it actually wrote anything.

Next I'm building the actual detection on top of these three hooks.

## Code for this post

[First LSM hooks](https://github.com/VandanBhuva/ebpf-malware-monitor/blob/7f46bcd7e9583029ab270a6a5e992139e7a99b73/src/kernel/monitor.bpf.c) · [Go loader](https://github.com/VandanBhuva/ebpf-malware-monitor/blob/7f46bcd7e9583029ab270a6a5e992139e7a99b73/src/user/main.go)

[Build log and reading guide](/series/ebpf-build-log/)
