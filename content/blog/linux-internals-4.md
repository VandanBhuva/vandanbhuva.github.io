---
title: "How can two processes have the same memory address?"
date: 2026-08-31T12:00:00-04:00
weight: 4
series: "linux-internals"
tags: ["linux","processes","memory","fork"]
description: "A child writes 200 and its parent still reads 100. Both print the same address. What did fork() actually copy?"
---

I got half of this one right.

I expected the child to print 200 and the parent to print 100. I also expected them to print different addresses. After all, the whole point of giving the child its own address space was that it had its own copy of `x`.

Save this as `addresses.c` and try it on Linux.

```c
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

int main(void)
{
    int x = 100;
    pid_t child = fork();
    if (child == -1) {
        perror("fork");
        return 1;
    }

    if (child == 0) {
        x = 200;
        printf("child   x=%d &x=%p\n", x, (void *)&x);
        return 0;
    }

    if (waitpid(child, NULL, 0) == -1) {
        perror("waitpid");
        return 1;
    }
    printf("parent  x=%d &x=%p\n", x, (void *)&x);
    return 0;
}
```

```bash
gcc -std=c11 -Wall -Wextra addresses.c -o addresses
./addresses
```

```text
child   x=200 &x=0x7ffe3ca442d0
parent  x=100 &x=0x7ffe3ca442d0
```

Both addresses end in `42d0`. The rest of the digits match too. Your address will probably be different.

The parent waited until the child exited, so there's no question of the parent sneaking in a read before the child wrote 200. The child had already printed its new value. How did the parent read 100 from the same address?

## The bit missing from the printout

`%p` gave me a **virtual address**. To work out which physical memory it refers to, you also need to know whose address space you're looking at.

Linux maintains mappings between virtual pages and physical memory. A page is a chunk of memory that the system manages as a unit. The CPU uses page tables to translate addresses using the mappings for the process that's running.

Here's one way those mappings can look after the child writes to `x`, while both processes are still alive. I've shortened the address to V.

```text
Parent's address space                  Physical memory
     V  ------------------------------> page A   x = 100

Child's address space
     V  ------------------------------> page B   x = 200
```

The two processes can use the same number V to get to different bytes. In fact, for this local variable inherited through `fork()`, keeping the virtual address is exactly what you'd want. Imagine the parent had set `int *p = &x` before the fork. The copied pointer has to make sense in the child too.

## Does Linux copy a gigabyte just to start a child?

My other assumption was that if the parent had a gigabyte of private memory, Linux would immediately have to find another gigabyte and copy it over.

Think about a shell launching a command. It creates a child and the child often replaces its entire program image almost immediately. That's a lot of copying for memory the child might never look at.

Linux uses **copy-on-write** for ordinary private writable memory. Take one page and imagine neither process has written to it since the fork.

```text
Parent's mapping of V  ----+
                           +----> page A   x = 100
Child's mapping of V   ----+
```

Both mappings can point to the same physical page. While it's shared this way, Linux write-protects the mappings. Reads can carry on as usual.

Now the child tries to write. The CPU raises a page fault, which gives Linux a chance to handle the write. If the page is still shared and a private copy is needed, Linux copies the page, updates the child's mapping and lets the instruction try again. This time the write goes to page B.

It's a whole page that can get copied, even though all I changed was one integer.

## Why protect the parent's mapping too?

Try reversing the example in your head. The child hasn't touched `x` yet. The parent writes 300.

If the parent could write straight into the shared page, the child would suddenly see 300. That would break the same guarantee we relied on when the child wrote first. Either process might be the first writer.

There's also a limit to what this little program tells us. The output shows independent values at the same virtual address. It can't tell us when a physical page was copied. `x` lives alongside other data on the stack in a typical unoptimized build. Either process might have written to that page before it got to the line we care about.

## Quick revision

- **Same address, same physical memory?** You'd need to know both mappings.
- **No writes, no cost to fork?** Linux still has work to do, including creating the task and setting up page tables.
- **Which side pays for the first private copy?** Either side can trigger one by writing while the page is shared.

Try adding `int *p = &x` before the fork. Write through `*p` in the child and print both `p` and `&x` in each process. Then run the whole program again. Compare the addresses within a run before comparing them across runs.

## Resources

- [Linux fork(2) implementation notes](https://man7.org/linux/man-pages/man2/fork.2.html)
- [Linux page tables and page faults](https://docs.kernel.org/6.16/mm/page_tables.html)
- [OSTEP Chapter 13 on address spaces](https://pages.cs.wisc.edu/~remzi/OSTEP/vm-intro.pdf)
