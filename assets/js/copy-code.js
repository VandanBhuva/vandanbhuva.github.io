if (navigator.clipboard?.writeText) {
  for (const code of document.querySelectorAll("article .prose pre > code")) {
    const block = code.closest(".highlight") ?? code.parentElement;
    const controls = document.createElement("div");
    controls.className = "code-copy";

    const status = document.createElement("span");
    status.setAttribute("role", "status");

    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Copy";
    button.setAttribute("aria-label", "Copy code block");
    button.addEventListener("click", async () => {
      status.textContent = "";
      try {
        await navigator.clipboard.writeText(code.textContent);
        status.textContent = "Copied";
      } catch {
        status.textContent = "Copy failed. Select the code to copy it.";
      }
    });

    controls.append(status, button);
    block.before(controls);
  }
}
