import type { KeyboardEvent } from "react";

// Tab still reaches secondary actions. Arrow keys follow only the visible
// destinations and disclosures, never a neighboring edit or delete button.
const rowSelector = [
  "button.explorer-group-title", ".database-folder-toggle", ".profile-row", ".object-row",
  ".explorer-session", ".explorer-project-item", ".explorer-items-more",
].join(",");
const directional = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "Escape"]);

function visibleRows(root: Element) {
  return Array.from(root.querySelectorAll<HTMLButtonElement>(rowSelector))
    .filter(button => !button.disabled && !button.closest("[hidden]") && button.getClientRects().length > 0);
}

export function navigateExplorer(event: KeyboardEvent<HTMLElement>, search: HTMLInputElement | null, filtering: boolean) {
  const { target, key } = event;
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
      event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || !directional.has(key)) return;
  const list = event.currentTarget.querySelector(".explorer-scroll");
  if (!list) return;
  const row = target instanceof HTMLButtonElement && target.matches(rowSelector) && list.contains(target) ? target : null;
  if (!row && (target !== search || (key !== "ArrowDown" && key !== "ArrowUp"))) return;

  let next: HTMLElement | null | undefined;
  if (row && key === "Escape") {
    next = search;
  } else if (row && (key === "ArrowLeft" || key === "ArrowRight")) {
    const disclosure = row.matches(".explorer-group-title,.database-folder-toggle");
    const right = key === "ArrowRight";
    if (disclosure && !filtering && right !== (row.getAttribute("aria-expanded") === "true")) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) row.click();
      return;
    }
    if (right && disclosure) {
      const branch = document.getElementById(row.getAttribute("aria-controls") ?? "");
      if (branch) next = visibleRows(branch)[0];
    } else if (!right) {
      const parent = row.closest(".explorer-group-content,.database-folder-contents");
      next = parent?.previousElementSibling?.querySelector<HTMLButtonElement>("button.explorer-group-title,.database-folder-toggle");
    }
  } else {
    const rows = visibleRows(list);
    if (!row || key === "Home" || key === "End") {
      next = key === "Home" || key === "ArrowDown" ? rows[0] : rows.at(-1);
    } else {
      const index = rows.indexOf(row);
      if (index === -1) return;
      next = key === "ArrowDown" ? rows[index + 1] : index === 0 ? search : rows[index - 1];
    }
  }
  event.preventDefault();
  event.stopPropagation();
  next?.focus();
}
