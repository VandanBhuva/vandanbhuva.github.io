---
title: "What is a file in Linux?"
date: 2026-12-04T12:00:00-05:00
weight: 16
series: "linux-internals"
tags: ["linux", "filesystems", "vfs", "lsm"]
description: "Two names can lead to the same inode, two descriptors can share an offset, and a deletion attempt can end before the inode hook sees it."
---

If I open a file and its hard link, then read one byte from each descriptor, do I get the first two bytes of the file or the first byte twice? What if I open the file once and use `dup()` for the second descriptor?

## Four names in one directory

Run the three Bash blocks in order in a fresh Linux terminal. Keep that terminal open between blocks. Start by creating a temporary directory. If either setup step fails, the shell stops before writing any files.

~~~bash
demo=$(mktemp -d) || exit 1
cd "$demo" || exit 1
printf 'ABCDEF\n' > report.txt
cp report.txt copy.txt
ln report.txt alias.txt
ln -s report.txt shortcut.txt

ls -i report.txt copy.txt alias.txt shortcut.txt
ls -iL shortcut.txt
~~~

The first listing shows that `report.txt` and `alias.txt` have the same inode number. All the entries in this example are on the same filesystem. `copy.txt` has a different inode number even though its contents match. Changing the mode of `report.txt` also changes it for `alias.txt` since both names lead to the same inode.

`shortcut.txt` has an inode of its own. It stores the target name `report.txt`, which Linux looks up relative to the directory containing the symlink. Adding `-L` tells `ls` to follow the link, so the second listing shows the inode number of `report.txt`. In C, `stat()` follows a final symlink and `lstat()` examines the link itself. [Linux manual pages for stat and lstat](https://man7.org/linux/man-pages/man2/stat.2.html), [Symbolic and hard links](https://man7.org/linux/man-pages/man7/symlink.7.html).

Here's how I'd draw that first listing. I've made up the inode numbers.

~~~text
Name in the directory        Inode
report.txt ──────────┐
                     ├────── 100   ABCDEF
alias.txt ───────────┘
copy.txt ─────────────────── 101   ABCDEF
shortcut.txt ─────────────── 102   stores the name "report.txt"
~~~

Linux uses a **dentry** to represent a name in a parent directory. In this example each of the four names has its own dentry. Follow the arrows from `report.txt` and `alias.txt` and you'll see why changing the mode through either name affects both.

For a resolved location, Linux pairs a dentry with a mount in a `struct path`. As a result, two lookups can reach the same dentry and inode through different mounts and still have different resolved paths. A normal open through our symlink follows it and reaches the same resolved path as a direct open of `report.txt`. [Linux VFS documentation](https://docs.kernel.org/6.16/filesystems/vfs.html), [Linux 6.16 definition of struct path and path_equal](https://raw.githubusercontent.com/torvalds/linux/v6.16/include/linux/path.h).

## What remembers the offset?

If you've used `exec` to replace a shell with another program, the first line might look odd. Where's the program to run? With only redirections, [Bash's `exec` builtin](https://www.gnu.org/software/bash/manual/html_node/Bourne-Shell-Builtins.html) applies them to the current shell.

`3<report.txt` opens the file for reading on descriptor 3. The next line opens the hard link separately on 4. Look closely at the ampersand in `5<&3`. It tells Bash to duplicate descriptor 3 onto 5. Each `head` then gets one of those descriptors as standard input and reads a byte. The last line closes all three descriptors.

~~~bash
exec 3<report.txt
exec 4<alias.txt
exec 5<&3

head -c 1 <&3
head -c 1 <&4
head -c 1 <&5
printf '\n'

exec 3<&- 4<&- 5<&-
~~~

~~~text
AAB
~~~

The first read advances the offset shared by 3 and 5 to 1. Descriptor 4 still starts at 0 because its separate open created its own **open file description**. Descriptor 5 shares the first opening, so it picks up at `B`. Linux represents each opening with a `struct file` that holds the offset. The shell's `5<&3` shares that object just as `dup()` does. [Linux manual page for open](https://man7.org/linux/man-pages/man2/open.2.html#DESCRIPTION), [Linux manual page for dup](https://man7.org/linux/man-pages/man2/dup.2.html#DESCRIPTION).

~~~text
3 ──┐
    ├── struct file, offset 2 ── path ── report.txt dentry ──┐
5 ──┘                                                      ├── same inode
4 ───── struct file, offset 1 ── path ── alias.txt dentry ───┘
~~~

This explains why a Linux Security Module (LSM) hook called `file_open` receives a `struct file *`. During an ordinary open, that object already represents the proposed opening. A callback can inspect its resolved location and access mode. If the hook returns an error, the kernel goes to cleanup and skips the filesystem's open callback. Userspace gets no descriptor for that opening. [Linux 6.16 do_dentry_open](https://github.com/torvalds/linux/blob/v6.16/fs/open.c#L902-L970).

## What does unlink remove?

Now suppose a process calls `unlink("report.txt")`. Linux can remove the name from its parent directory without opening the target file. The ordinary permission checks therefore include write and search permission on the **parent directory**. Even a file with mode `0400` can be unlinked by a caller who has the necessary directory permissions, assuming the filesystem is writable and other checks pass. [Linux manual page for unlink](https://man7.org/linux/man-pages/man2/unlink.2.html#ERRORS).

In the Linux 6.16 syscall path, `do_unlinkat()` resolves the parent and looks up the target entry. The path-level LSM check receives the parent's `struct path` and the target's dentry. After that check, `vfs_unlink()` calls `may_delete()`. If those checks pass, the inode-level LSM check receives the parent's inode and the same target dentry. Its arguments carry the name being removed and the directory it comes from. They carry no mount identity. [Linux 6.16 do_unlinkat and vfs_unlink](https://github.com/torvalds/linux/blob/v6.16/fs/namei.c#L4572-L4662).

~~~text
unlink("report.txt")
        |
        v
resolve parent + look up target
        |
        v
path_unlink(parent path, target dentry)  [when enabled]
        |
        v
may_delete()  [includes parent directory permission checks]
        |
        v
inode_unlink(parent inode, target dentry)
        |
        v
filesystem's unlink callback
~~~

This is a simplified source trace. An error at any of the checks shown exits the path before the stages below it. On this path, an inode-hook denial means the kernel never calls the filesystem callback to remove the entry. A successful callback return from the security hook lets execution continue. The filesystem operation can still fail. [Linux 6.16 vfs_unlink](https://github.com/torvalds/linux/blob/v6.16/fs/namei.c#L4572-L4605).

Say a process tries to unlink five existing files in a directory it can search but cannot write to. Assume all five reach `may_delete()`, and the caller has no capability that overrides the directory permission check. Each attempt ends there. An `inode_unlink` counter stays at **zero**. Now give the caller write permission and try again. Suppose all five pass the security checks this time, but the filesystem returns an error on two of them.

| What we count | First run | Second run |
|---|---:|---:|
| Calls to `unlink()` | 5 | 5 |
| Visits to `path_unlink` (enabled here) | 5 | 5 |
| Rejections by `may_delete()` | 5 | 0 |
| Visits to `inode_unlink` | 0 | 5 |
| Names successfully removed | 0 | 3 |

These are two hypothetical runs with no retries. If all I logged was `inode_unlink`, I'd miss every attempt in the first run. In the second I'd see all five and still have no idea which three succeeded. To answer both questions, I'd record syscall entry and match each call with its return value.

## Try one more change

In the same temporary directory, predict what each `cat` will show after you remove and then recreate `report.txt`.

~~~bash
[[ -n $demo && $PWD == "$demo" ]] || exit 1
rm report.txt
cat alias.txt
cat shortcut.txt
printf 'XYZ\n' > report.txt
cat shortcut.txt
~~~

Keep three distinctions in mind when you read a filesystem hook. An inode identifies the filesystem object, while a dentry represents a particular name. A resolved path adds the mount, and an open file description holds state such as the current offset. The position of a hook in the call chain tells you which attempts reach it and which work can still fail afterward.

1. What would change in the read experiment if descriptor 4 came from a separate open of `report.txt`?
2. Which unlink hook has access to the mount used to resolve the parent directory?
3. If a monitor sees 80 inode-hook events, what else would it need to count successful userspace unlink calls?
