// Progressive enhancement only: every action also works as a plain form without this script.

function announce(text: string): void {
  const live = document.getElementById("live-status");
  if (live) live.textContent = text;
}

function watchChanges(): void {
  if (!("EventSource" in window)) return;
  let first: string | null = null;
  const source = new EventSource("/events");
  source.addEventListener("change", (e) => {
    const version = (e as MessageEvent<string>).data;
    if (first === null) {
      first = version;
      return;
    }
    if (version === first) return;
    const live = document.getElementById("live-status");
    if (!live || live.querySelector("button")) return;
    live.textContent = "New data is available. ";
    const reload = document.createElement("button");
    reload.type = "button";
    reload.textContent = "Reload";
    reload.addEventListener("click", () => location.reload());
    live.append(reload);
  });
}

/** Sends the new position through the same moveBefore queue command the server applies. */
function submitMove(itemId: string, beforeItemId: string | null): void {
  const form = document.getElementById("dnd-form") as HTMLFormElement | null;
  if (!form) return;
  (form.elements.namedItem("itemId") as HTMLInputElement).value = itemId;
  (form.elements.namedItem("beforeItemId") as HTMLInputElement).value = beforeItemId ?? "";
  form.submit();
}

function titleOf(li: HTMLElement): string {
  return li.querySelector("h3")?.textContent?.trim() ?? li.dataset.itemId ?? "item";
}

function enableReordering(list: HTMLOListElement): void {
  let grabbed: HTMLLIElement | null = null;
  let origin: { next: Element | null } | null = null;
  const items = () => Array.from(list.querySelectorAll<HTMLLIElement>(":scope > li"));
  const position = (li: HTMLLIElement) => `${items().indexOf(li) + 1} of ${items().length}`;

  const drop = (li: HTMLLIElement) => {
    const next = li.nextElementSibling as HTMLLIElement | null;
    const moved = origin?.next !== li.nextElementSibling;
    li.classList.remove("grabbed");
    li.setAttribute("aria-grabbed", "false");
    grabbed = null;
    origin = null;
    if (!moved) {
      announce(`${titleOf(li)} dropped; position unchanged.`);
      return;
    }
    announce(`${titleOf(li)} dropped at position ${position(li)}. Saving.`);
    submitMove(li.dataset.itemId ?? "", next?.dataset.itemId ?? null);
  };

  for (const li of items()) {
    li.setAttribute("aria-grabbed", "false");
    li.draggable = true;
    li.addEventListener("keydown", (e) => {
      if (e.target !== li) return;
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        if (grabbed === li) {
          drop(li);
        } else if (!grabbed) {
          grabbed = li;
          origin = { next: li.nextElementSibling };
          li.classList.add("grabbed");
          li.setAttribute("aria-grabbed", "true");
          announce(
            `${titleOf(li)} picked up at position ${position(li)}. Use the arrow keys, then Space to drop or Escape to cancel.`,
          );
        }
      } else if (grabbed === li && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        if (e.key === "ArrowUp" && li.previousElementSibling) {
          list.insertBefore(li, li.previousElementSibling);
        } else if (e.key === "ArrowDown" && li.nextElementSibling) {
          list.insertBefore(li.nextElementSibling, li);
        }
        li.focus();
        announce(`${titleOf(li)} moved to position ${position(li)}.`);
      } else if (grabbed === li && e.key === "Escape") {
        e.preventDefault();
        list.insertBefore(li, origin?.next ?? null);
        li.classList.remove("grabbed");
        li.setAttribute("aria-grabbed", "false");
        grabbed = null;
        origin = null;
        li.focus();
        announce(`Reordering cancelled; ${titleOf(li)} is back at position ${position(li)}.`);
      }
    });
    li.addEventListener("dragstart", (e) => {
      grabbed = li;
      origin = { next: li.nextElementSibling };
      li.classList.add("grabbed");
      e.dataTransfer?.setData("text/plain", li.dataset.itemId ?? "");
    });
    li.addEventListener("dragover", (e) => {
      if (!grabbed || grabbed === li) return;
      e.preventDefault();
      const box = li.getBoundingClientRect();
      const after = e.clientY > box.top + box.height / 2;
      list.insertBefore(grabbed, after ? li.nextElementSibling : li);
    });
    li.addEventListener("dragend", () => {
      if (grabbed) drop(grabbed);
    });
  }
}

document.addEventListener("DOMContentLoaded", () => {
  watchChanges();
  const list = document.querySelector<HTMLOListElement>("#backlog[data-dnd='on']");
  if (list) enableReordering(list);
});
