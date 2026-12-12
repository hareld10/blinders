/**
 * Click / type / select on elements found by ref. Runs in the content script's isolated world, so
 * the prototypes and globals used here are the isolated world's own: a page that overrides
 * HTMLInputElement.prototype.value or EventTarget.prototype.dispatchEvent in its main world does
 * not change what these functions do. Events are synthetic (isTrusted = false).
 */
import { ProtocolError } from "../shared/protocol.js";

type Win = Window & typeof globalThis;

function winOf(el: Element): Win {
  const w = el.ownerDocument?.defaultView as Win | null;
  if (!w) throw new ProtocolError("not_actionable", "element is not in a window");
  return w;
}

function assertUsable(el: Element): void {
  if (!el.isConnected) throw new ProtocolError("stale_ref", "the element is gone from the page; take a new snapshot");
  if ((el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true") {
    throw new ProtocolError("not_actionable", "the element is disabled");
  }
}

function fire(el: Element, w: Win, type: string, init: EventInit = {}): boolean {
  return el.dispatchEvent(new w.Event(type, { bubbles: true, cancelable: true, composed: true, ...init }));
}

function mouse(el: Element, w: Win, type: string): void {
  const r = el.getBoundingClientRect?.();
  const clientX = r ? r.left + r.width / 2 : 0;
  const clientY = r ? r.top + r.height / 2 : 0;
  const Ctor = type.startsWith("pointer") && w.PointerEvent ? w.PointerEvent : w.MouseEvent;
  el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, clientX, clientY, button: 0 }));
}

export function clickElement(el: Element): void {
  assertUsable(el);
  const w = winOf(el);
  (el as HTMLElement).scrollIntoView?.({ block: "center", inline: "center" });
  mouse(el, w, "pointerdown");
  mouse(el, w, "mousedown");
  (el as HTMLElement).focus?.({ preventScroll: true });
  mouse(el, w, "pointerup");
  mouse(el, w, "mouseup");
  if (el instanceof w.HTMLElement) el.click();
  else mouse(el, w, "click");
}

function nativeValueSetter(el: Element, w: Win): ((v: string) => void) | undefined {
  const proto = el instanceof w.HTMLTextAreaElement ? w.HTMLTextAreaElement.prototype : el instanceof w.HTMLInputElement ? w.HTMLInputElement.prototype : undefined;
  const set = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : undefined;
  return set ? (v: string) => set.call(el, v) : undefined;
}

const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "password", "number", "date", "time", "datetime-local", "month", "week"]);

export function typeInto(el: Element, text: string, opts: { clear?: boolean; submit?: boolean } = {}): void {
  assertUsable(el);
  const w = winOf(el);
  (el as HTMLElement).scrollIntoView?.({ block: "center", inline: "center" });
  (el as HTMLElement).focus?.({ preventScroll: true });
  const clear = opts.clear ?? true;
  if (el instanceof w.HTMLInputElement || el instanceof w.HTMLTextAreaElement) {
    if (el instanceof w.HTMLInputElement && !TEXT_INPUT_TYPES.has(el.type)) {
      throw new ProtocolError("not_actionable", `cannot type into an input of type ${el.type}`);
    }
    if (el.readOnly) throw new ProtocolError("not_actionable", "the field is read-only");
    const setValue = nativeValueSetter(el, w) ?? ((v: string) => (el.value = v));
    setValue(clear ? text : el.value + text);
    fire(el, w, "input", { cancelable: false });
    fire(el, w, "change", { cancelable: false });
  } else if ((el as HTMLElement).isContentEditable) {
    if (clear) el.textContent = text;
    else el.append(el.ownerDocument.createTextNode(text));
    fire(el, w, "input", { cancelable: false });
  } else {
    throw new ProtocolError("not_actionable", "the element does not take text");
  }
  if (opts.submit) {
    const key = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    const proceed = el.dispatchEvent(new w.KeyboardEvent("keydown", key));
    el.dispatchEvent(new w.KeyboardEvent("keypress", key));
    el.dispatchEvent(new w.KeyboardEvent("keyup", key));
    const form = (el as HTMLInputElement).form;
    if (proceed && form && el instanceof w.HTMLInputElement) {
      if (typeof form.requestSubmit === "function") form.requestSubmit();
      else form.submit();
    }
  }
}

/** Select options of a native <select> by value or by visible label. Returns nothing page-written. */
export function selectOptions(el: Element, values: string[]): void {
  assertUsable(el);
  const w = winOf(el);
  if (!(el instanceof w.HTMLSelectElement)) {
    throw new ProtocolError("not_actionable", "not a native <select>; open it with click and pick an option instead");
  }
  if (!el.multiple && values.length !== 1) throw new ProtocolError("not_actionable", "this select takes exactly one value");
  const options = Array.from(el.options);
  const picked = values.map((v) => {
    const opt = options.find((o) => o.value === v) ?? options.find((o) => o.label.trim() === v.trim() || o.text.trim() === v.trim());
    if (!opt) throw new ProtocolError("not_actionable", "no option with that value or label");
    if (opt.disabled) throw new ProtocolError("not_actionable", "that option is disabled");
    return opt;
  });
  (el as HTMLElement).focus?.({ preventScroll: true });
  for (const o of options) o.selected = picked.includes(o);
  fire(el, w, "input", { cancelable: false });
  fire(el, w, "change", { cancelable: false });
}
