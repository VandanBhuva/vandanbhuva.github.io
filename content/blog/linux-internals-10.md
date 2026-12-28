---
title: "Why Linux file permissions aren't always enough"
date: 2026-11-13T12:00:00-05:00
weight: 10
series: "linux-internals"
tags: ["linux", "permissions", "security", "lsm"]
description: "My editor and a PDF converter run as the same user. Which permission bit lets one read private.txt and keeps the other out?"
---

If I run `chmod 0600 private.txt`, who can read the file?

I'd have said “just me.” But if I open the file in my editor, I'm already relying on another program being able to read it. What happens if a PDF converter I started from the same terminal tries to open it too?

I picked `input.pdf` in the converter's file dialog. I didn't pick `private.txt`. How much of that distinction did I manage to get across to Linux with `0600`?

## Two programs, one file

We can try the file permissions part without installing a PDF converter. I'll use `cat` and `head`. One prints the whole file and the other prints just the first line. I put one line in the file so it'll be easy to see if both got it.

Start in a new, empty directory on Linux as your regular user, without `sudo`. Before you run this, predict how many times you'll see `my notes` at each mode.

```bash
echo 'my notes' > private.txt

for mode in 0600 0644 0200; do
    chmod "$mode" private.txt
    stat -c '%A' private.txt
    cat private.txt
    head -n 1 private.txt
done
```

Each time through the loop, `chmod` changes the permissions and `stat` prints them. Then both programs try to read the file.

Here's the output on Ubuntu under WSL2, running as UID 1000.

```text
-rw-------
my notes
my notes
-rw-r--r--
my notes
my notes
--w-------
cat: private.txt: Permission denied
head: cannot open 'private.txt' for reading: Permission denied
```

Both programs printed my notes before I got around to giving anyone else read permission.

## Which three bits did Linux check?

Take the first line of output and split it up.

```text
-    rw-    ---    ---
     owner  group  others
```

The first dash says it's a regular file. Each set of three characters after that has a place for read (`r`), write (`w`) and execute (`x`). A dash in one of those places means the permission is missing.

The digits in `chmod` are octal. Read contributes 4, write 2 and execute 1. Add up the ones you want. I want to read and write my notes, so I get 4 + 2 = 6. The leading zero leaves the special mode bits clear in this example.

| Mode | Owner | Group | Others |
|---|---|---|---|
| `0600` | `rw-` | `---` | `---` |
| `0644` | `rw-` | `r--` | `r--` |
| `0200` | `-w-` | `---` | `---` |

So far I can work out the permissions from the number. I still need to know which column the converter gets.

Suppose I own both files and start the editor and converter under my account. For file access Linux uses a user ID called the filesystem UID, or FSUID. It usually matches the effective UID. Here it's 1000 for both processes.

```text
editor (FSUID 1000)  ----\
                          >  private.txt (owner 1000)
converter (FSUID 1000) --/        |
                                  v
                               owner bits
```

Assume both programs can get to the file through its parent directories. There's no extended access control list on the file, neither program has privileges to bypass the mode check and each attempt opens the file afresh for reading.

Linux compares the editor's FSUID with the file's owner ID. They match, so it checks the owner bits. At `0600` the first of those bits is `r`. The editor can read the file.

Now do the same comparison for the converter. It's 1000 against 1000 again. The converter gets the very same `r`. Being a different program doesn't put it in the “others” column.

If the owner IDs hadn't matched, Linux would have checked whether the process belonged to the file's group. A member gets the group bits. Anyone left gets the others bits.

This also explains the last two errors in the experiment. I still owned the file at `0200`. I'd given myself permission to write it and taken away my permission to read it.

## What would I have to change?

I could run the converter under another account. Suppose its FSUID is now 2000 and it can still get to the file. At `0600` the editor can read it and the converter can't. I'd have to arrange for that account to be able to read `input.pdf` too.

That's a useful way to separate programs. But say I want to keep both running as me. As long as they both match the owner, changing the owner read bit changes the answer for both of them.

The control I have as the owner over these permissions is an example of **discretionary access control (DAC)**. I can decide to share my notes with other users by changing the mode. What I can't express with those bits is “let me read my notes through the editor but keep the converter out.”

## What if I make the file readable by everyone?

Suppose the system also enforces a rule for the converter. Of the two files in our example, it's allowed to read only `input.pdf`. The editor is allowed to read `private.txt`. Both programs are back to FSUID 1000.

This is a worked example. The shell commands above didn't install any rules for `cat` or `head`.

With `private.txt` at `0600`, the editor gets a file descriptor, a number it can pass to `read()` to get the contents. The converter passes the owner check too, but its rule denies the open. It gets a permission error and no descriptor.

Here's where I got stuck. If I now run `chmod 0644 private.txt`, shouldn't the converter be able to read it? Everyone has read permission.

That would have worked for the converter running as UID 2000 in the previous example, where the mode was the only thing keeping it out. Look at what changed this time.

```text
         owner   group   others
0600      rw-     ---     ---
0644      rw-     r--     r--
          ^
      both programs
```

I'd just widened access to my private file for other users. The converter was still getting “Permission denied” in this example, and I'd changed the only two columns it didn't use.

The rule restricting the converter is still in force. This is an example of **mandatory access control (MAC)**. Owning the file lets me change its mode. It doesn't give me authority to lift that restriction on the converter.

## The file it's supposed to read

Try the reverse. Leave the converter's policy alone and change `input.pdf` from `0600` to `0200`. The policy specifically allows the converter to read this file. Can it open it now?

| Fresh read-only open | Mode | Owner can read? | Would policy allow it? | Result |
|---|---|---|---|---|
| Editor opens `private.txt` | `0600` | Yes | Yes | Opens |
| Converter opens `private.txt` | `0600` | Yes | No | Denied |
| Converter retries `private.txt` | `0644` | Yes | No | Denied |
| Converter opens `input.pdf` | `0600` | Yes | Yes | Opens |
| Converter retries `input.pdf` | `0200` | No | Yes | Denied |

I'd get “Permission denied” for both files on the retries, for opposite reasons. The converter needs both permissions. Allowing `input.pdf` in the policy doesn't put the missing `r` back.

I wrote “would policy allow it?” because I can answer that by reading the rule. If an earlier check already rejected the request, the kernel can return the error without ever asking that policy question. The error alone doesn't tell me which check failed.

## Who knows what a PDF converter is allowed to read?

The code that opens a file has to work for any program. Imagine having to edit that code every time someone wanted to try a different way of restricting applications.

Linux provides the **Linux Security Modules (LSM) framework**. It gives security implementations places in the kernel, called hooks, where they can check an operation before it's allowed to go ahead.

Take AppArmor as a concrete example. AppArmor can associate a set of rules called a *profile* with an application. Suppose the converter is running under an enforced profile.

```text
Converter requests a read-only open of private.txt
                       |
             Kernel reaches an LSM hook
                       |
             AppArmor checks the request  <--- Loaded profile
                       |
                  Access denied
                       |
            Kernel returns an error
```

The framework provides the place to ask. AppArmor supplies the code that checks the request. The profile says which files this converter can read. Even if the converter never checks its own filename arguments, the kernel can still refuse the open.

## Do I have to rewrite the permission function?

Say I decide to convert my notes to a PDF too. I want to let the converter read `private.txt` this time. Does that mean changing the function that checks the filename?

If I'd written the check like this, they would.

```text
allow the read if the filename is "input.pdf"
```

But I could also write the function to answer a more general question.

```text
does the active profile allow this program to read this file?
```

Now the filenames live in the profile. The code already knows how to check a read rule. Someone authorized to change the profile can add read access to `private.txt` and reload the profile. With AppArmor, editing the profile on disk alone leaves the old rules active until the new profile is loaded.

Leave `private.txt` at `0600` and have the converter try again. This time the open succeeds. The owner read bit was there all along.

## Quick revision

1. Which permission bits did the editor and converter use at `0644`?
2. Why did the converter fail to open `input.pdf` at `0200` even though its profile allowed the read?
3. If the rule changes, which part needs updating?

**Answers.** Both used the owner bits. At `0200` the owner has only write permission. AppArmor already understands read rules, so changing the rule and reloading the profile is enough here.

## Try it with one more mode

Run just the loop again, changing its first line to `for mode in 0244; do`. That's write only for the owner and read only for the group and others.

Before running it, predict whether Linux will try the “others” column if the owner column doesn't give you what you asked for.

I got two permission errors again. The line just above them was `--w-r--r--`. There are two `r`s on that line and neither of them is mine.

When you're done, remove the test file with `rm private.txt`.

## Resources

- [chmod(1)](https://man7.org/linux/man-pages/man1/chmod.1.html) explains the octal digits under “DESCRIPTION.”
- [path_resolution(7)](https://man7.org/linux/man-pages/man7/path_resolution.7.html) covers how Linux selects a permission class and where the FSUID comes in. Look for “Permissions.”
- [open(2)](https://man7.org/linux/man-pages/man2/open.2.html) describes what the caller gets back on success and failure.
- [Linux Security Module usage](https://docs.kernel.org/admin-guide/LSM/index.html) introduces the framework. [AppArmor](https://docs.kernel.org/admin-guide/LSM/apparmor.html) describes profiles.
- [Ubuntu's AppArmor guide](https://ubuntu.com/server/docs/how-to/security/apparmor/) shows how to reload an edited profile.
