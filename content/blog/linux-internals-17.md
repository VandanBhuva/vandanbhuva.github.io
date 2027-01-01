---
title: "Why reconstructing a Linux path gets tricky"
date: 2026-12-07T12:00:00-05:00
weight: 17
series: "linux-internals"
draft: false
tags: ["linux", "filesystems", "mounts", "namespaces"]
description: "Follow a file's parent pointers to the root of its filesystem, then use a mount to find the rest of its path."
---

If I have the kernel's directory entry for `annual.pdf`, can I work backward to `/srv/storage/reports/annual.pdf`?

I can get `annual.pdf` from the entry itself. Its parent gives me `reports`. I expect the next parent to give me `storage`. Instead I get a directory that points to itself.

Here's the layout. The two columns are separate filesystems. The one on the right is mounted at `/srv/storage`.

```text
Filesystem A                  Filesystem B
/                             / (root B)
└── srv                       └── reports
    └── storage                   └── annual.pdf

Mount transition upward: root B → storage
```

Start at `annual.pdf` and follow the parent pointers. Before looking at the code below, write down the names you'd collect. Where would you get the name `storage`?

## Where the parent pointers stop

A **dentry** is the kernel object representing a name in a directory. Its `d_parent` points to the parent dentry. The root of filesystem B is its own parent. The walk can collect `annual.pdf` and `reports` and recognize that it's reached a root, but the name `storage` lives in filesystem A. The Linux VFS documentation introduces dentries in [Directory Entry Cache (dcache)](https://docs.kernel.org/6.16/filesystems/vfs.html#directory-entry-cache-dcache).

At filesystem B's root, the mount gives the walk its next entry, `storage`, in the parent filesystem. Now we have `annual.pdf → reports → storage → srv`. Read those names in reverse to get the path.

In Linux 6.16, `struct path` pairs a dentry with a mount. In `prepend_path()`'s helper, you can see the walk switch to the mountpoint dentry and parent mount when it reaches the current mount's root. That's the information missing when you start with a bare dentry. [Linux 6.16, path.h](https://github.com/torvalds/linux/blob/v6.16/include/linux/path.h#L7-L18) · [Linux 6.16, d_path.c](https://github.com/torvalds/linux/blob/v6.16/fs/d_path.c#L93-L130).

## What if the file also appears under /backup?

A **bind mount** lets me take a directory tree that's already visible and make it appear somewhere else too. If I bind `/srv/storage` at `/backup`, I can open the same file through `/backup/reports/annual.pdf`. See “Bind mount operation” in [mount(8)](https://man7.org/linux/man-pages/man8/mount.8.html).

Now change just one thing. What if I bind **only the reports directory** at `/backup`?

~~~text
Directory mounted at /backup       File as seen through that mount
/srv/storage                       /backup/reports/annual.pdf
/srv/storage/reports               /backup/annual.pdf
~~~

In the second case, `reports` still has a parent in filesystem B. But when I walk up from `annual.pdf` through that mount, I have to cross over to `backup` as soon as I reach `reports`. Otherwise I'd put an extra directory in the path.

That's why [the kernel's walk](https://github.com/torvalds/linux/blob/v6.16/fs/d_path.c#L93-L130) checks `dentry == mnt->mnt.mnt_root`. A filesystem root points to itself. A **mount root** is whichever directory starts the tree exposed by this mount. In the first example those happen to be the same directory.

## Whose path are we trying to reconstruct?

Go back to mounting all of filesystem B. A **mount namespace** determines which mounts a group of processes sees and where they appear. Suppose an administrator and a worker process have different mount namespaces. Here's the part each can see.

~~~text
Administrator's view             Worker's view
/                                /
└── srv                          └── backup
    └── storage                      └── reports
        └── reports                      └── annual.pdf
            └── annual.pdf
~~~

The worker opens `/backup/reports/annual.pdf`. The administrator wrote a rule for `/srv/storage/reports/annual.pdf`. Could we just keep a list of trusted mounts instead of walking the administrator's tree?

Let's give the administrator's mount ID 120 and the worker's mount ID 175. For now the trusted list contains only 120. Before looking at the table, decide which directory name you'd put above `reports` in **each** view.

| Question | Answer |
|---|---|
| Which mount did the worker use? | 175, at `/backup` |
| Does the trusted list contain 175? | No |
| Where does the administrator's view place root B? | `/srv/storage` |
| Which path does the rule see if we use that view as our reference? | `/srv/storage/reports/annual.pdf` |
| Does that path match the rule? | Yes |

Add 175 to the list and the mount check changes to yes. The reference walk still goes through `storage`. That's the difference I kept tripping over. I knew the worker had used `backup`, so I kept wanting to write `backup` into the administrator's path too.

A mount list is useful when I care which mounts the worker may use. I still need rules for individual files within each mount. And if I copy the mount hierarchy into a [new namespace](https://man7.org/linux/man-pages/man7/mount_namespaces.7.html), the copies get their own identities. I have to decide whether to approve those too. Our example keeps the IDs fixed. In a running system, [ordinary mount IDs](https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html) can be reused after unmounting.

## Try the walk with two views

This Python 3 model creates no mounts. Each view has one way to reach filesystem B. Try changing the caller’s transition from `ROOT_B` to `REPORTS` later to reproduce the subdirectory bind mount.

```python
ROOT, SRV, STORAGE, BACKUP, ROOT_B, REPORTS, ANNUAL = range(7)

# Each dentry has a name and a parent.
dentries = {
    ROOT: ("", ROOT),
    SRV: ("srv", ROOT),
    STORAGE: ("storage", SRV),
    BACKUP: ("backup", ROOT),
    ROOT_B: ("", ROOT_B),
    REPORTS: ("reports", ROOT_B),
    ANNUAL: ("annual.pdf", REPORTS),
}

reference_mounts = {ROOT_B: STORAGE}
caller_mounts = {ROOT_B: BACKUP}
trusted_mount_ids = {120}
caller_mount_id = 175


def walk(dentry, transitions):
    names = []
    while dentry != ROOT:
        if dentry in transitions:
            dentry = transitions[dentry]
            continue
        name, parent = dentries[dentry]
        if parent == dentry:
            return None
        names.append(name)
        dentry = parent
    return "/" + "/".join(reversed(names))


policy_path = "/srv/storage/reports/annual.pdf"
print("Caller view:", walk(ANNUAL, caller_mounts))
print("Caller mount approved:", caller_mount_id in trusted_mount_ids)
print("Reference view:", walk(ANNUAL, reference_mounts))
print("Reference path matches:", walk(ANNUAL, reference_mounts) == policy_path)
print("Missing reference transition:", walk(ANNUAL, {}))
```

I get the following output on Ubuntu.

```text
Caller view: /backup/reports/annual.pdf
Caller mount approved: False
Reference view: /srv/storage/reports/annual.pdf
Reference path matches: True
Missing reference transition: None
```

The last line is worth keeping separate from a policy denial. The walk has found `reports/annual.pdf` but can't place filesystem B in the reference hierarchy. Returning `None` lets the caller handle that case explicitly. Comparing the partial path against rules rooted in the reference hierarchy could match a name on an unrelated filesystem.

## What if the administrator sees both mounts?

~~~text
Reference namespace
/
├── srv
│   └── storage ── mount 120 ──┐
│                              ├── root B
└── backup ─────── mount 175 ──┘
~~~

Now try filling in `reference_mounts[ROOT_B]`. Should it be `STORAGE` or `BACKUP`? Our dictionary has room for exactly one answer. Linux can tell us about both mounts. Given only the file dentry, we have to decide which route counts for the rule.

We could designate a preferred mount, check both paths, or treat the result as ambiguous. Choosing the lower mount ID would pick `storage` in this example. That's a convention we'd be imposing. Linux hasn't declared that spelling canonical.

## Can we recover what the caller typed?

Suppose `/home/lee/latest-report` is a symlink to the PDF. Consider these three alternative calls in the administrator's view.

~~~c
open("/srv/storage/reports/annual.pdf", O_RDONLY);
open("/srv/storage/reports/./annual.pdf", O_RDONLY);
open("/home/lee/latest-report", O_RDONLY);
~~~

All three can leave us with the same dentry and mount. The dot in the second call and the [symlink](https://man7.org/linux/man-pages/man7/symlink.7.html) in the third have already done their jobs by the time we start walking backward. Even if we know exactly which mount to follow, we can't tell which string the caller supplied.

## Try it again

1. Remove the reference transition for root B. Which names can the walk still collect? Why can't it finish the path?
2. Add `175` to `trusted_mount_ids`. Which line changes? Which path does the reference walk still produce?
3. Move the reference transition from `STORAGE` to `BACKUP` while keeping the same `policy_path`. What changed in the decision, and what stayed the same about `annual.pdf`?
