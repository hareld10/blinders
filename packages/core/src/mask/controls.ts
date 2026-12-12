/** Interactive elements: role detection and state (value, checked, disabled). */
import { collapse } from "./dom.js";

const ROLE_ATTR: Record<string, string> = {
  button: "button",
  link: "link",
  checkbox: "checkbox",
  radio: "radio",
  switch: "switch",
  tab: "tab",
  menuitem: "menuitem",
  menuitemcheckbox: "menuitemcheckbox",
  menuitemradio: "menuitemradio",
  option: "option",
  combobox: "combobox",
  listbox: "listbox",
  textbox: "textbox",
  searchbox: "textbox",
  slider: "slider",
  spinbutton: "spinbutton",
  treeitem: "treeitem",
};

/** Role of an interactive element, or null for everything else. */
export function roleOf(el: Element, tag: string): string | null {
  const roleAttr = el.getAttribute("role");
  if (roleAttr) {
    const r = (roleAttr.trim().split(/\s+/)[0] ?? "").toLowerCase();
    const mapped = ROLE_ATTR[r];
    if (mapped) return mapped;
  }
  switch (tag) {
    case "a":
    case "area":
      return el.hasAttribute("href") ? "link" : null;
    case "button":
      return "button";
    case "summary":
      return "button";
    case "textarea":
      return "textbox";
    case "select": {
      const sel = el as HTMLSelectElement;
      const size = parseInt(el.getAttribute("size") || "0", 10);
      return sel.multiple || size > 1 ? "listbox" : "combobox";
    }
    case "input": {
      const type = (el.getAttribute("type") || "").trim().toLowerCase();
      if (type === "hidden") return null;
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (type === "button" || type === "submit" || type === "reset" || type === "image" || type === "file" || type === "color") {
        return "button";
      }
      // text, search, email, url, tel, password, number, date, time and unknown types
      return "textbox";
    }
  }
  const editable = el.getAttribute("contenteditable");
  if (editable !== null && editable.trim().toLowerCase() !== "false") {
    const parent = el.parentElement;
    const parentEditable = parent ? parent.getAttribute("contenteditable") : null;
    if (parentEditable === null || parentEditable.trim().toLowerCase() === "false") return "textbox";
  }
  return null;
}

/** Controls whose name comes from labels/attributes and whose children are not content. */
export function isLeafControl(el: Element, tag: string, role: string): boolean {
  if (tag === "input" || tag === "select" || tag === "textarea") return true;
  return role === "textbox" || role === "combobox" || role === "listbox" || role === "slider" || role === "spinbutton";
}

/** Labelable controls that take their name from <label> elements. */
export function isLabelable(tag: string): boolean {
  return tag === "input" || tag === "select" || tag === "textarea" || tag === "meter" || tag === "progress" || tag === "output";
}

export function isDisabled(el: Element): boolean {
  if ((el as HTMLButtonElement).disabled === true) return true;
  if (el.hasAttribute("disabled") && /^(button|input|select|textarea|fieldset|option|optgroup)$/i.test(el.localName || "")) {
    return true;
  }
  return (el.getAttribute("aria-disabled") || "").toLowerCase() === "true";
}

export function isChecked(el: Element, tag: string): "checked" | "mixed" | "" {
  if (tag === "input") {
    const input = el as HTMLInputElement;
    if (input.indeterminate) return "mixed";
    return input.checked ? "checked" : "";
  }
  const v = (el.getAttribute("aria-checked") || el.getAttribute("aria-pressed") || "").toLowerCase();
  if (v === "true") return "checked";
  if (v === "mixed") return "mixed";
  return "";
}

export function isSelected(el: Element): boolean {
  return (el.getAttribute("aria-selected") || "").toLowerCase() === "true";
}

/** Current value of a text-like input or textarea (passwords are starred). */
export function inputValue(el: Element, tag: string): string {
  const value = (el as HTMLInputElement).value;
  let v = typeof value === "string" ? value : (el.getAttribute("value") ?? "");
  if (tag === "input" && (el.getAttribute("type") || "").toLowerCase() === "password") {
    v = "*".repeat(Math.min(v.length, 8));
  }
  return v;
}

/** Shown in place of a selected option whose label must not be shown. */
export const MASKED_OPTION = "[untrusted option]";

/**
 * Labels of the selected options of a <select>. Options in `masked` (marked untrusted, or hidden)
 * show as MASKED_OPTION; the raw `value` of an option is never used.
 */
export function selectValue(el: Element, masked: ReadonlySet<Element>): string {
  const sel = el as HTMLSelectElement;
  const out: string[] = [];
  const opts = sel.options;
  if (opts) {
    for (let i = 0; i < opts.length; i++) {
      const o = opts[i];
      if (!o || !o.selected) continue;
      out.push(masked.has(o) ? MASKED_OPTION : collapse(o.label || o.text || ""));
    }
  }
  return out.join(", ");
}

/** Value of a slider/spinbutton. */
export function rangeValue(el: Element, tag: string): string {
  if (tag === "input") return (el as HTMLInputElement).value ?? "";
  return el.getAttribute("aria-valuetext") ?? el.getAttribute("aria-valuenow") ?? "";
}
