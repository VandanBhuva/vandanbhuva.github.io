---
title: "Why does a Linux process have four user IDs?"
date: 2026-10-12T12:00:00-04:00
weight: 7
series: "linux-internals"
tags: ["linux","processes","credentials"]
description: "Read the Uid line in /proc/self/status and follow what can change across exec even when the PID stays the same."
---

If I want to know which user a process is running as, I'd expect to look up its UID and be done with it. On Linux I can open `/proc/<pid>/status` and find a line called `Uid`.

There are four numbers on that line. On my machine all four were 1000, which didn't help much.

## Reading our own credentials

I wanted to see which of those numbers I'd get back from `getuid()` and `geteuid()`. Here's `uids.c`.

```c
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(void)
{
    printf("getuid()  = %u\n", (unsigned)getuid());
    printf("geteuid() = %u\n", (unsigned)geteuid());

    FILE *status = fopen("/proc/self/status", "r");
    if (!status) {
        perror("fopen");
        return 1;
    }
    char line[256];
    while (fgets(line, sizeof line, status)) {
        if (strncmp(line, "Uid:", 4) == 0) {
            fputs(line, stdout);
            break;
        }
    }
    fclose(status);
    return 0;
}
```

```bash
gcc -std=c11 -Wall -Wextra uids.c -o uids
./uids
```

```text
getuid()  = 1000
geteuid() = 1000
Uid:	1000	1000	1000	1000
```

I used `/proc/self/status` so the same process makes both calls and reads its own status. If you run `cat /proc/self/status` in a terminal, `self` refers to the process opening the file, which in that case is `cat`.

With four identical values you could match the two calls to any columns you liked. The [documentation for the status file](https://man7.org/linux/man-pages/man5/proc_pid_status.5.html) gives their order.

| Column | Name | What I'd use it to explain |
|---|---|---|
| 1 | Real UID | The user identity returned by `getuid()`. In this example it came from the user who launched the program. |
| 2 | Effective UID | The identity returned by `geteuid()` and used in many permission checks. |
| 3 | Saved set-user-ID | An identity a program can switch its effective UID back to under the UID-changing rules. |
| 4 | Filesystem UID | The user identity Linux uses for file access checks. It normally follows the effective UID. |

## Same PID, different permissions

Here's the example that made the four columns useful to me. Suppose user 1000 runs a program with its set-user-ID bit set and the file belongs to root, UID 0. Assume an ordinary single-threaded process and an exec where Linux honors that bit. These are illustrative numbers. The program above doesn't change any credentials.

```text
                       PID    real   effective   saved   filesystem
before exec           2100    1000      1000      1000      1000
after exec            2100    1000         0         0         0
```

The same process is still there. Ask `getuid()` and it still says 1000. Ask `geteuid()` and now it says 0.

The effective UID took the file owner's value. Linux copied that effective UID into the saved ID during exec. The filesystem UID followed the effective UID. That's how I ended up with three zeros while the first column stayed put.

Now imagine the program temporarily drops its effective UID back to 1000. If it keeps the saved ID of 0, it can later regain that effective identity under the applicable rules. Now the effective and saved IDs have different jobs, something the original row of four 1000s hid.

There are conditions on this example. For one, Linux ignores the set-user-ID effect on a filesystem mounted with `nosuid`. And knowing the UID alone won't settle every access check. Group membership, capabilities and additional security policy can all matter.

## Why make a copy to change a number?

Linux keeps credentials in a structure called `struct cred`. More than one task can hold a reference to the same credentials. Suppose A and B share them and A needs to change its effective UID. Editing that object in place would change what B sees too.

```text
Before                          After A commits its change

A ----+                         A ------> new credentials
      +---> old credentials
B ----+                         B ------> old credentials
```

I initially put the copy at the point where the kernel commits the change. There's a useful distinction in the [kernel's credentials documentation](https://docs.kernel.org/6.16/security/credentials.html). In the ordinary update path, `prepare_creds()` prepares a private copy. The kernel can adjust and check it. `commit_creds()` installs the result for the calling task. If the proposed change fails its checks, the old credentials are still there.

## Quick revision

In the hypothetical row after exec, what would `getpid()`, `getuid()` and `geteuid()` print, in that order?

2100, 1000 and 0. I find that a useful sanity check whenever a diagram has a process ID and several user IDs right next to each other.

Try replacing `Uid:` with `Gid:` in the program. Change the two calls and their labels to `getgid()` and `getegid()` too. Then look for the separate `Groups:` line in `/proc/$$/status`. Which of those fields is a list rather than four fixed columns?

## Resources

- [getuid(2) and geteuid(2)](https://man7.org/linux/man-pages/man2/getuid.2.html)
- [Linux process credentials and groups](https://man7.org/linux/man-pages/man7/credentials.7.html)
- [Credential changes during execve(2)](https://man7.org/linux/man-pages/man2/execve.2.html)
- [When a process can change its effective UID](https://man7.org/linux/man-pages/man2/seteuid.2.html)
