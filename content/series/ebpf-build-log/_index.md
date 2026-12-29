---
title: "eBPF ransomware detector"
description: "Building a kernel-level ransomware behavior monitor with eBPF and BPF LSM, and hardening it against evasion."
---

I wanted to know how many files a Linux agent could save once a process started encrypting them. Then my detector killed my desktop session. Getting it to leave the right processes alone turned out to be just as much work.

I’m building the [monitor on GitHub](https://github.com/VandanBhuva/ebpf-malware-monitor) in C and Go. [Part 1](/blog/ebpf-build-log-1/) starts with a single file open. Here’s where the design stood by [Part 12](/blog/ebpf-build-log-12/).

{{< detector "overview" >}}

## Where to start

- **Linux internals.** [Why a filename lost its directory](/blog/ebpf-build-log-4/) and [how I put it back](/blog/ebpf-build-log-10/).
- **Performance.** [What my first benchmark actually measured](/blog/ebpf-build-log-5/), [where the events went](/blog/ebpf-build-log-6/) and [what I moved into the kernel](/blog/ebpf-build-log-11/).
- **Detection.** [Which process did it?](/blog/ebpf-build-log-7/) [What changed in the file?](/blog/ebpf-build-log-8/) [Which processes should I stop?](/blog/ebpf-build-log-12/)

## What the tests tell me

In [the first comparison](/blog/ebpf-build-log-9/), the old build flagged 6 of 12 benign runs and the new one flagged 0 of 24. But with one busy writer, the share of expected events reaching the queue fell from 80% to 17%. A shorter queue looked good until I counted what never got in.

By Part 12 the agent caught all five simulations that split the work across processes. In one test a writer and a separate renamer still got through 214 of 1,000 files. That’s why I report how many files survived as well as whether the agent stopped the attack. These are simulations on my VM. The [test results and limitations](https://github.com/VandanBhuva/ebpf-malware-monitor#known-limitations) change as I work on the agent.

## All posts, newest first
