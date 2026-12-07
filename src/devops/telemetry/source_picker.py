"""Custom marimo/anywidget multi-source picker with inline archive management."""

from __future__ import annotations

import anywidget
import traitlets

_ESM = r"""
function render({ model, el }) {
  let isOpen = false;
  let showArchived = false;

  const root = document.createElement("div");
  root.className = "sp-root";

  const labelEl = document.createElement("span");
  labelEl.className = "sp-label";
  labelEl.textContent = "Source";

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "sp-trigger";
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");

  const triggerText = document.createElement("span");
  triggerText.className = "sp-trigger-text";

  const chevron = document.createElement("span");
  chevron.className = "sp-chevron";
  chevron.textContent = "▾";

  trigger.append(triggerText, chevron);
  root.append(labelEl, trigger);

  const popover = document.createElement("div");
  popover.className = "sp-popover";
  popover.style.display = "none";
  root.append(popover);

  el.append(root);

  function positionPopover() {
    const rect = trigger.getBoundingClientRect();
    const minW = Math.max(rect.width, 260);
    popover.style.minWidth = `${minW}px`;
    const popRect = popover.getBoundingClientRect();
    const popW = popRect.width || minW;
    const popH = popRect.height || 200;
    const margin = 8;
    let left = rect.left;
    if (left + popW > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - popW - margin);
    }
    let top = rect.bottom + 4;
    if (top + popH > window.innerHeight - margin && rect.top - popH - 4 > margin) {
      top = rect.top - popH - 4;
    }
    popover.style.top = `${top}px`;
    popover.style.left = `${left}px`;
  }

  function closePopover() {
    if (!isOpen) return;
    isOpen = false;
    popover.style.display = "none";
    trigger.setAttribute("aria-expanded", "false");
  }

  function openPopover() {
    isOpen = true;
    renderMenu();
    popover.style.display = "block";
    positionPopover();
    trigger.setAttribute("aria-expanded", "true");
  }

  function getState() {
    const sources = Array.isArray(model.get("sources")) ? model.get("sources") : [];
    const archivedList = Array.isArray(model.get("archived")) ? model.get("archived") : [];
    const archivedSet = new Set(archivedList);
    const rawSelected = Array.isArray(model.get("selected")) ? model.get("selected") : [];
    const selected = rawSelected.length > 0 ? rawSelected : [sources[0] || "prod"];
    const selectedSet = new Set(selected);
    const active = sources.filter((s) => !archivedSet.has(s));
    const archived = sources.filter((s) => archivedSet.has(s));
    return { sources, archivedList, archivedSet, selected, selectedSet, active, archived };
  }

  function orderSelected(selectedSet, sources) {
    const ordered = sources.filter((s) => selectedSet.has(s));
    for (const s of selectedSet) {
      if (!ordered.includes(s)) ordered.push(s);
    }
    return ordered;
  }

  function updateTrigger() {
    const { selected, archivedSet } = getState();
    triggerText.textContent = "";
    const nameSpan = document.createElement("span");
    if (selected.length === 1) {
      nameSpan.textContent = selected[0];
      triggerText.append(nameSpan);
      if (archivedSet.has(selected[0])) {
        const badge = document.createElement("span");
        badge.className = "sp-archived-pill";
        badge.textContent = "archived";
        triggerText.append(badge);
      }
    } else if (selected.length === 2) {
      nameSpan.textContent = `${selected[0]}, ${selected[1]}`;
      triggerText.append(nameSpan);
    } else {
      nameSpan.textContent = `${selected[0]} +${selected.length - 1}`;
      triggerText.append(nameSpan);
    }
  }

  function toggleSelected(sourceName) {
    const { sources, selectedSet } = getState();
    const next = new Set(selectedSet);
    if (next.has(sourceName)) {
      if (next.size <= 1) {
        return; // Keep at least one source selected.
      }
      next.delete(sourceName);
    } else {
      next.add(sourceName);
    }
    model.set("selected", orderSelected(next, sources));
    model.save_changes();
    updateTrigger();
    if (isOpen) {
      renderMenu(sourceName);
      positionPopover();
    }
  }

  function selectOnly(sourceName) {
    model.set("selected", [sourceName]);
    model.save_changes();
    updateTrigger();
    closePopover();
  }

  function toggleArchive(sourceName) {
    const { sources, archivedSet, selectedSet } = getState();
    const nextArchived = new Set(archivedSet);
    const archiving = !nextArchived.has(sourceName);
    if (archiving) {
      nextArchived.add(sourceName);
    } else {
      nextArchived.delete(sourceName);
    }
    model.set("archived", Array.from(nextArchived).sort());

    if (archiving && selectedSet.has(sourceName)) {
      const nextSelected = new Set(selectedSet);
      nextSelected.delete(sourceName);
      if (nextSelected.size === 0) {
        const remainingActive = sources.filter((s) => !nextArchived.has(s));
        if (remainingActive.length > 0) {
          const fallback = remainingActive.includes("prod")
            ? "prod"
            : remainingActive[0];
          nextSelected.add(fallback);
        } else {
          nextSelected.add(sourceName);
        }
      }
      model.set("selected", orderSelected(nextSelected, sources));
    }
    model.save_changes();
    updateTrigger();
    if (isOpen) {
      renderMenu();
      positionPopover();
    }
  }

  function createRow(sourceName, isArchived, isSelected, selectedCount) {
    const row = document.createElement("div");
    row.className = `sp-row${isSelected ? " sp-row-selected" : ""}${isArchived ? " sp-row-archived" : ""}`;

    const selectBtn = document.createElement("button");
    selectBtn.type = "button";
    selectBtn.className = "sp-row-select";
    selectBtn.setAttribute("role", "menuitemcheckbox");
    selectBtn.setAttribute("aria-checked", isSelected ? "true" : "false");
    selectBtn.dataset.source = sourceName;

    const box = document.createElement("span");
    box.className = `sp-checkbox${isSelected ? " sp-checkbox-checked" : ""}`;
    box.textContent = isSelected ? "✓" : "";

    const name = document.createElement("span");
    name.className = "sp-name";
    name.textContent = sourceName;

    selectBtn.append(box, name);
    selectBtn.addEventListener("click", () => {
      toggleSelected(sourceName);
    });

    const actions = document.createElement("div");
    actions.className = "sp-actions";

    if (!(isSelected && selectedCount === 1)) {
      const onlyBtn = document.createElement("button");
      onlyBtn.type = "button";
      onlyBtn.className = "sp-action-btn sp-only-btn";
      onlyBtn.textContent = "Only";
      onlyBtn.title = `Show only ${sourceName}`;
      onlyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        selectOnly(sourceName);
      });
      actions.append(onlyBtn);
    }

    const archiveBtn = document.createElement("button");
    archiveBtn.type = "button";
    archiveBtn.className = "sp-action-btn";
    archiveBtn.textContent = isArchived ? "Restore" : "Archive";
    archiveBtn.title = isArchived
      ? `Restore ${sourceName} to active sources`
      : `Archive ${sourceName} (hides from menu & suppresses sync warnings)`;
    archiveBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleArchive(sourceName);
    });
    actions.append(archiveBtn);

    row.append(selectBtn, actions);
    return row;
  }

  function renderMenu(focusSource) {
    const { sources, active, archived, selectedSet } = getState();
    popover.textContent = "";

    if (active.length === 0 && archived.length > 0) {
      showArchived = true;
    }

    if (active.length > 0) {
      for (const s of active) {
        popover.append(createRow(s, false, selectedSet.has(s), selectedSet.size));
      }
    } else {
      const empty = document.createElement("div");
      empty.className = "sp-empty";
      empty.textContent =
        sources.length === 0 ? "No sources found" : "All sources are archived";
      popover.append(empty);
    }

    if (archived.length > 0) {
      const divider = document.createElement("div");
      divider.className = "sp-divider";
      popover.append(divider);

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "sp-archived-toggle";
      toggleBtn.textContent = `${showArchived ? "▾" : "▸"} Archived (${archived.length})`;
      toggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        showArchived = !showArchived;
        renderMenu();
        positionPopover();
      });
      popover.append(toggleBtn);

      if (showArchived) {
        for (const s of archived) {
          popover.append(createRow(s, true, selectedSet.has(s), selectedSet.size));
        }
      }
    }

    if (focusSource) {
      const target = popover.querySelector(
        `.sp-row-select[data-source="${CSS.escape(focusSource)}"]`
      );
      if (target) target.focus();
    }
  }

  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    if (isOpen) {
      closePopover();
    } else {
      openPopover();
    }
  });

  const onDocMouseDown = (e) => {
    if (!isOpen) return;
    if (!e.composedPath().includes(root)) {
      closePopover();
    }
  };
  const onKeyDown = (e) => {
    if (e.key === "Escape" && isOpen) {
      closePopover();
      trigger.focus();
    }
  };
  const onScrollOrResize = () => {
    if (isOpen) {
      positionPopover();
    }
  };

  document.addEventListener("mousedown", onDocMouseDown);
  document.addEventListener("keydown", onKeyDown);
  window.addEventListener("scroll", onScrollOrResize, true);
  window.addEventListener("resize", onScrollOrResize);

  const onModelChange = () => {
    updateTrigger();
    if (isOpen) {
      renderMenu();
      positionPopover();
    }
  };
  model.on("change:selected", onModelChange);
  model.on("change:archived", onModelChange);
  model.on("change:sources", onModelChange);

  updateTrigger();

  return () => {
    document.removeEventListener("mousedown", onDocMouseDown);
    document.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("scroll", onScrollOrResize, true);
    window.removeEventListener("resize", onScrollOrResize);
    model.off("change:selected", onModelChange);
    model.off("change:archived", onModelChange);
    model.off("change:sources", onModelChange);
  };
}

export default { render };
"""

_CSS = r"""
.sp-root {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
  font-size: 13px;
  color: var(--foreground, #0f172a);
}
.sp-label {
  font-size: 13px;
  color: var(--foreground, #0f172a);
  white-space: nowrap;
}
.sp-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 140px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--border, #cbd5e1);
  background: var(--background, #ffffff);
  color: var(--foreground, #0f172a);
  font-size: 13px;
  cursor: pointer;
  line-height: 1.4;
}
.sp-trigger:hover {
  border-color: var(--ring, #94a3b8);
}
.sp-trigger-text {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.sp-chevron {
  font-size: 11px;
  opacity: 0.7;
}
.sp-archived-pill {
  font-size: 11px;
  padding: 0 5px;
  border-radius: 9999px;
  background: var(--muted, #f1f5f9);
  color: var(--muted-foreground, #64748b);
}
.sp-popover {
  position: fixed;
  z-index: 9999;
  max-height: 340px;
  overflow-y: auto;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--border, #cbd5e1);
  background: var(--popover, var(--background, #ffffff));
  color: var(--popover-foreground, var(--foreground, #0f172a));
  box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.18), 0 4px 10px -4px rgba(0, 0, 0, 0.1);
}
.sp-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-radius: 5px;
  padding: 2px 4px;
}
.sp-row:hover {
  background: var(--accent, var(--muted, #f1f5f9));
}
.sp-row-selected {
  font-weight: 600;
}
.sp-row-archived .sp-name {
  color: var(--muted-foreground, #64748b);
}
.sp-row-select {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex: 1;
  background: transparent;
  border: none;
  color: inherit;
  font: inherit;
  text-align: left;
  padding: 4px 4px;
  cursor: pointer;
}
.sp-checkbox {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border-radius: 3px;
  border: 1px solid var(--border, #94a3b8);
  background: var(--background, #ffffff);
  font-size: 10px;
  line-height: 1;
  color: var(--primary-foreground, #ffffff);
  flex-shrink: 0;
}
.sp-checkbox-checked {
  border-color: var(--primary, #2563eb);
  background: var(--primary, #2563eb);
}
.sp-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.sp-action-btn {
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--muted-foreground, #64748b);
  font-size: 11px;
  padding: 2px 6px;
  cursor: pointer;
  opacity: 0.7;
}
.sp-only-btn {
  opacity: 0;
}
.sp-row:hover .sp-action-btn,
.sp-row:focus-within .sp-action-btn {
  opacity: 1;
  border-color: var(--border, #cbd5e1);
  background: var(--background, #ffffff);
  color: var(--foreground, #0f172a);
}
.sp-action-btn:hover {
  border-color: var(--ring, #94a3b8);
}
.sp-divider {
  height: 1px;
  margin: 4px 2px;
  background: var(--border, #e2e8f0);
}
.sp-archived-toggle {
  display: block;
  width: 100%;
  text-align: left;
  background: transparent;
  border: none;
  border-radius: 5px;
  padding: 5px 8px;
  font-size: 12px;
  font-weight: 500;
  color: var(--muted-foreground, #64748b);
  cursor: pointer;
}
.sp-archived-toggle:hover {
  background: var(--accent, var(--muted, #f1f5f9));
  color: var(--foreground, #0f172a);
}
.sp-empty {
  padding: 6px 8px;
  font-size: 12px;
  color: var(--muted-foreground, #64748b);
}
"""


class SourcePickerWidget(anywidget.AnyWidget):
    """Multi-select popover source picker with inline Only / Archive / Restore actions."""

    _esm = _ESM
    _css = _CSS

    sources = traitlets.List(traitlets.Unicode()).tag(sync=True)
    selected = traitlets.List(traitlets.Unicode()).tag(sync=True)
    archived = traitlets.List(traitlets.Unicode()).tag(sync=True)
