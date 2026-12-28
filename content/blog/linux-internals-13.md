---
title: "How BPF LSM works"
date: 2026-11-27T12:00:00-05:00
weight: 13
series: "linux-internals"
tags: ["linux", "ebpf", "lsm", "c"]
description: "Linux registers security callbacks at boot. How can a program attached later block a signal, even after the process that loaded it exits?"
---

If Linux registers its security callbacks at boot, how can a program you wrote this afternoon stop one process from sending a signal to another without rebooting the machine?

Suppose a worker calls `kill(2001, SIGTERM)`. PID 2001 belongs to a second worker running as the same user. For this example it handles SIGTERM by logging the request and carrying on. The ordinary permission checks pass, and you see a line in its log.

An administrator wants to block that signal. They run a tool that loads a BPF program with the new rule. The load succeeds, but attachment fails. If the worker tries again, would you still expect to see a line in the log?

Yes, assuming everything else stays the same. The kernel has the program and a place to call it. What's missing is the connection between the two. That connection has a lifetime of its own, which explains how the rule can keep working even after the tool exits.

## What was there at boot?

A Linux Security Module (LSM) can register a callback for a particular operation. The hook for sending a signal is called `task_kill`. The kernel already ships with a security module called **BPF LSM**. When it's active, one of the callbacks it registers at boot is `bpf_lsm_task_kill`.

Here's the odd part. In Linux v6.16, that callback amounts to this, after expanding the macros.

```c
noinline int bpf_lsm_task_kill(struct task_struct *p,
                               struct kernel_siginfo *info,
                               int sig, const struct cred *cred)
{
    return 0;
}
```

Why register a function that just returns zero? It gives BPF programs a named place to attach. With nothing attached, the signal request can continue past BPF LSM.

If you search the source for a function written out like that, it's easy to miss. Linux reads the [same hook definition](https://github.com/torvalds/linux/blob/v6.16/include/linux/lsm_hook_defs.h#L254-L255) twice. One macro [joins `bpf_lsm_` and `task_kill` to generate the function](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/bpf_lsm.c#L20-L30). Another [puts its address in the table that BPF LSM registers](https://github.com/torvalds/linux/blob/v6.16/security/bpf/hooks.c#L10-L28).

### Is it active on this machine?

[`CONFIG_BPF_LSM=y`](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/Kconfig#L92-L100) tells you what support was built into the kernel. At boot, Linux [selects the modules to initialize](https://github.com/torvalds/linux/blob/v6.16/security/security.c#L452-L461) using the configured list or an `lsm=` override.

On a system with securityfs mounted at its usual location, you can [read the active list](https://github.com/torvalds/linux/blob/v6.16/Documentation/admin-guide/LSM/index.rst#L25-L30).

```bash
cat /sys/kernel/security/lsm
```

Look for `bpf`. You could see it there before writing a single line of your signal check.

## How does the loader find the right function?

Here's the declaration for our example. We'll call the program `check_signal` and leave out the code that identifies the two workers.

```c
SEC("lsm/task_kill")
int BPF_PROG(check_signal, struct task_struct *p,
             struct kernel_siginfo *info, int sig,
             const struct cred *cred, int ret)
```

Start with `SEC`. When the compiler creates the object file, it puts the instructions for `check_signal` in a section named `lsm/task_kill`. The file format is ELF, short for Executable and Linkable Format.

The userspace library **libbpf** reads that name. Its [section table](https://github.com/torvalds/linux/blob/v6.16/tools/lib/bpf/libbpf.c#L9553-L9555) recognizes `lsm/`. For this attachment type, libbpf [adds the prefix `bpf_lsm_`](https://github.com/torvalds/linux/blob/v6.16/tools/lib/bpf/libbpf.c#L9979-L10031) to `task_kill` and looks up the function in the kernel's type information, stored in BPF Type Format (BTF).

```text
Section in the object file       lsm/task_kill
                                     └── task_kill
Kernel function to look up       bpf_lsm_task_kill
BPF program to attach            check_signal
```

Rename `check_signal` to `check_worker` and the lookup still finds the same target. Change the section and you've told the loader to look somewhere else.

## What changes when attachment succeeds?

Go back to the failed attachment. The administrator has a program that passed the kernel's checks during [loading](https://github.com/torvalds/linux/blob/v6.16/Documentation/bpf/libbpf/libbpf_overview.rst#L45-L67). This time, suppose [attachment succeeds](https://github.com/torvalds/linux/blob/v6.16/tools/lib/bpf/libbpf.c#L12775-L12790). The loader gets a **BPF link**, an object representing the connection between this program and its target.

The worker makes the same call again. Here's the path through Linux v6.16, assuming earlier checks pass and this is the only BPF program on the hook.

```text
Worker calls kill(2001, SIGTERM)
                |
       check_kill_permission()
                |
        security_task_kill()
                |
       BPF LSM's task_kill callback
                |
       attached check_signal runs
                |
           returns -EPERM
                |
       kernel skips the send
```

The [signal code](https://github.com/torvalds/linux/blob/v6.16/kernel/signal.c#L799-L833) has already found the target task when it calls [the security wrapper](https://github.com/torvalds/linux/blob/v6.16/security/security.c#L3658-L3676). At the BPF LSM callback, kernel-generated code called a [trampoline](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/trampoline.c#L509-L526) runs the attached program. How does `check_signal` know which task and which signal to check?

That's the job of the second macro, [`BPF_PROG`](https://github.com/torvalds/linux/blob/v6.16/tools/lib/bpf/bpf_tracing.h#L642-L684). It gives the program named, typed arguments by reading positions in the context the kernel supplies.

| Slot | Name | What the program receives |
|---|---|---|
| 0 | `p` | Target task |
| 1 | `info` | Signal information |
| 2 | `sig` | Signal number |
| 3 | `cred` | Explicit sender credentials, or NULL for the current sender |
| 4 | `ret` | Incoming BPF result, initially zero |

The [BPF LSM interface](https://docs.kernel.org/6.16/bpf/prog_lsm.html) adds the last slot to the four arguments in the native hook. Even if the program never looks at `info`, dropping it would move `ret` to slot 3. On this path the kernel passes a null credential pointer, so both slots can look like zero. You could read the wrong one and get the answer you expected.

Suppose the program recognizes the pair of workers and returns `-EPERM`. Follow the error back to [the code that would send the signal](https://github.com/torvalds/linux/blob/v6.16/kernel/signal.c#L1411-L1422). It only attempts the send if the permission check returned zero. The caller gets a permission error and worker 2001 never receives this SIGTERM.

## Can you detach a program and use it again?

Linux has a test that does exactly that. It uses a different hook, `file_mprotect`, which runs when a process asks to change the permissions on a region of memory.

Look at [`test_lsm_basic()`](https://github.com/torvalds/linux/blob/v6.16/tools/testing/selftests/bpf/prog_tests/test_lsm.c#L99-L117). It calls `lsm__open_and_load()` **once**, then passes the same `skel` to `test_lsm()` **twice** before destroying it. The [skeleton](https://github.com/torvalds/linux/blob/v6.16/Documentation/bpf/libbpf/libbpf_overview.rst#L78-L93) is libbpf's generated C interface to the BPF object. It gives the test access to the loaded programs, their data and the functions for attaching and detaching them.

There's an easy detail to mix up here. The [documentation example](https://docs.kernel.org/6.16/bpf/prog_lsm.html) checks whether a virtual memory area (VMA) lies in the **heap**. The [selftest's `test_int_hook`](https://github.com/torvalds/linux/blob/v6.16/tools/testing/selftests/bpf/progs/lsm.c#L84-L107) checks whether the VMA spans the **stack** start address and whether the process ID matches `monitored_pid`.

Follow just the memory check through [one pass of `test_lsm()`](https://github.com/torvalds/linux/blob/v6.16/tools/testing/selftests/bpf/prog_tests/test_lsm.c#L55-L97).

1. The test attaches the programs. Before the memory check, it sets `monitored_pid` to its own PID.
2. It asks [`mprotect()` to make a stack page readable, writable and executable](https://github.com/torvalds/linux/blob/v6.16/tools/testing/selftests/bpf/prog_tests/test_lsm.c#L22-L36). When both conditions match, the BPF program increments `mprotect_count` and returns `-EPERM`.
3. The test expects `mprotect()` to return `-1` with `errno` set to `EPERM`. It also expects `mprotect_count` to equal 1.
4. It detaches the programs and resets the counters. The next pass can attach the same loaded programs again.

Why check the counter if the call already failed? The error alone wouldn't tell you whether this particular BPF check ran. The counter records that it reached the branch that denied the request. These are assertions in the v6.16 source. I didn't run the kernel selftest.

## What if the loader exits?

Back to the two workers. The administrator closes the tool that attached `check_signal`. Will the next SIGTERM get through?

Follow the references. The loader gets a file descriptor for the loaded program and another for the link. The [link itself holds a reference to the program](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/syscall.c#L3121-L3126). That arrow matters.

```text
program descriptor ─────────────────► check_signal
                                           ▲
link descriptor ──────► attached link ─────┘
                              ▲
optional pin in bpffs ────────┘
```

Exiting closes the loader's descriptors. If that drops the [last reference to the link](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/syscall.c#L3186-L3209), the kernel [releases the attachment](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/syscall.c#L3370-L3380). The line in the second worker's log comes back.

To keep the check in place, the loader can [**pin the link**](https://github.com/torvalds/linux/blob/v6.16/tools/bpf/bpftool/Documentation/bpftool-link.rst#L48-L52) before exiting. A pin gives a kernel object a path in the BPF filesystem (bpffs), usually mounted at `/sys/fs/bpf`. The path holds a reference. Suppose it's the only reference left after the loader exits.

| What stays pinned after the loader exits? | Does this check still block SIGTERM? |
|---|---|
| Only the program | No. The code remains loaded, but the link is gone. |
| The attached link | Yes. The link keeps the program alive too. |

[Removing the path](https://github.com/torvalds/linux/blob/v6.16/include/uapi/linux/bpf.h#L268-L290) drops the pin's reference. If another process still has the link open, removing the path alone won't stop enforcement.

A pin lasts only within the running system. The [BPF filesystem](https://github.com/torvalds/linux/blob/v6.16/kernel/bpf/inode.c#L1018-L1040) holds references to kernel objects in memory. After a reboot, a startup service would have to load and attach the program again. You could see `bpf` in the active LSM list throughout this example and still need to ask who holds the link.

## Try it in ordinary C

You can see both parts of the declaration without loading anything into the kernel.

### Where did the compiler put `multiply`?

Save this as `math.c`. The first line is the [definition of `SEC`](https://github.com/torvalds/linux/blob/v6.16/tools/lib/bpf/bpf_helpers.h#L35-L51) we need for this example.

```c
#define SEC(name) __attribute__((section(name), used))

int add(int a, int b) { return a + b; }

SEC("demo/math")
int multiply(int a, int b) { return a * b; }
```

Compile it and look at the symbol table.

```bash
cc -c math.c
objdump -t math.o
```

Find the lines ending in `add` and `multiply`. You'll see `.text` beside `add` and `demo/math` beside `multiply`. Try moving the `SEC` line above `add` and run the two commands again. The section name follows it.

### What if we leave out an argument?

Suppose we pass two worker PIDs and the result of a previous check to a function. It only uses the last argument. Can we drop the middle one?

```c
int full(int sender, int target, int prior) { return prior; }
int shortened(int sender, int prior) { return prior; }
```

Here's the part of `BPF_PROG` you can mimic with an array. Count out one slot for each parameter, starting at zero. Before you read on, predict what each call returns.

```c
int ctx[] = {1001, 2001, 0};

full(ctx[0], ctx[1], ctx[2]);
shortened(ctx[0], ctx[1]);
```

The first returns zero. The second returns 2001. Removing the unused `target` parameter moved `prior` into the target's slot.

Now change 2001 to zero. Both calls give you the answer you expected, even though one is reading the wrong slot. That's why I'd count the arguments before deleting an unused one.

## Quick revision

1. Why can `bpf` appear in the active LSM list even after attachment fails?
2. Which name tells libbpf where to attach, `check_signal` or `lsm/task_kill`?
3. Why does pinning just the program leave the second worker free to receive SIGTERM after the loader exits?

**Answers.** The list shows the security module initialized at boot. The section name `lsm/task_kill` identifies the intended target. A program pin keeps the code loaded. Once the last link reference is gone, the native callback remains registered and returns its default of zero.

## Resources

- [LSM BPF Programs](https://docs.kernel.org/6.16/bpf/prog_lsm.html). Start with the heap example and follow the extra `ret` argument.
- [The life cycle of a BPF application](https://github.com/torvalds/linux/blob/v6.16/Documentation/bpf/libbpf/libbpf_overview.rst#L42-L67). See what libbpf does between opening the object and attaching the program.
- [The Linux selftest](https://github.com/torvalds/linux/blob/v6.16/tools/testing/selftests/bpf/prog_tests/test_lsm.c#L55-L117) and [its BPF program](https://github.com/torvalds/linux/blob/v6.16/tools/testing/selftests/bpf/progs/lsm.c#L84-L107). Follow `mprotect_count` from the stack check to the assertion.
- [Pinning a BPF object](https://github.com/torvalds/linux/blob/v6.16/include/uapi/linux/bpf.h#L268-L290). Look at what keeps the object alive after its file descriptor closes.
