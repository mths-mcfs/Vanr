// Scripts the runner runs in the page's isolated world, and the keys and selectors the actions use.
import { createHash } from "node:crypto";
import type { ElementFacts } from "@vanr/engine/browser-policy";

/** Isolated world of the runner's scripts: the page reaches neither their variables nor swaps the prototypes. */
export const WORLD = "vanr-agent";

export const KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  Backspace: { code: "Backspace", vk: 8 },
  Delete: { code: "Delete", vk: 46 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  Home: { code: "Home", vk: 36 },
  End: { code: "End", vk: 35 },
  PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 },
  Space: { code: "Space", vk: 32, text: " " },
};

/** The page's visible text. Chrome prints what `-webkit-text-security` masks as dots, and no field's value. */
export const READ_SCRIPT = `(() => {
  // The cut carries "…": the runner checks whether what is left before it is the start of a secret.
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n');
  return text.length > 15000 ? text.slice(0, 15000) + '…' : text;
})()`;

/** AX roles of what one can interact with; the rest of the tree only counts when it matches `CONTROLS`. */
export const CONTROL_ROLES: ReadonlySet<string> = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "treeitem",
]);
const CONTROLS =
  "a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[contenteditable=''],[contenteditable=true],summary";

// The text of an element with what its slots and open components show, which innerText leaves out, and without
// what is typed in the fields inside it. `all` takes the hidden text too. Masked text (the slot masks it, not the
// parent it was written in) comes out as dots, like innerText's.
const SHOWN_TEXT = `const shown = (n, all) => {
    if (n.nodeType === 3) {
      const st = getComputedStyle(n.assignedSlot || n.parentElement || n.getRootNode().host);
      return !all && st.visibility !== "visible" ? "" : st.webkitTextSecurity === "none" ? n.data : n.data.replace(/\\S/g, "•");
    }
    if (n.nodeType !== 1 || /^(TEXTAREA|SELECT)$/.test(n.tagName) || (all && n.isContentEditable)) return "";
    const slotted = n.tagName === "SLOT" ? n.assignedNodes() : [];
    const parts = n.shadowRoot ? n.shadowRoot.childNodes : slotted.length ? slotted : null;
    const { display, contentVisibility } = getComputedStyle(n);
    // content-visibility does nothing on these boxes: what is inside them shows.
    const skips = contentVisibility === "hidden" && !/^(inline|contents|ruby.*|(inline-)?table(?!-c[ea]).*)$/.test(display);
    if (!all && (display === "none" || skips)) return "";
    if (!all && !parts && display !== "contents" && !Array.from(n.querySelectorAll("*")).some((e) => e.shadowRoot || e.tagName === "SLOT"))
      return n.getClientRects().length ? n.innerText || "" : "";
    return Array.from(parts || n.childNodes, (c) => shown(c, all)).join(" ");
  };`;

/**
 * One line per node the agent can use, `null` for the others: hidden, or inside a closed shadow root (Chrome's own
 * controls too). `roles` has the AX role of each node, or "" when the role alone does not make it a control. The
 * AX tree's names and values stay out: both carry what is typed in a masked field (the name, through
 * `aria-labelledby`). A password, a field where the runner typed a secret (marked in the isolated world, away
 * from the page) and a field the page masks come out without the value.
 */
export const LIST_FN = `function (roles, ...nodes) {
  const marked = globalThis.__vanrSecretFields;
  const cut = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
  ${SHOWN_TEXT}
  const open = (el) => { let r = el.getRootNode(); while (r instanceof ShadowRoot && r.mode === 'open') r = r.host.getRootNode(); return r === document; };
  return nodes.map((el, i) => {
    if (el.nodeType !== 1 || el.tagName === 'OPTION' || !(roles[i] || el.matches(${JSON.stringify(CONTROLS)})) || !open(el)) return null;
    const r = el.getBoundingClientRect(), st = getComputedStyle(el);
    if (!(r.width > 0 && r.height > 0) || st.visibility === 'hidden' || st.display === 'none') return null;
    const secret = (!!marked && marked.has(el)) || st.webkitTextSecurity !== 'none';
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? (el.type || 'text') : /^(button|select|textarea|summary)$/.test(tag) ? tag : roles[i] || tag);
    const lab = el.labels && el.labels.length ? el.labels[0].innerText : '';
    const own = shown(el);
    const val = secret || el.type === 'password' || el.type === 'checkbox' || el.type === 'radio' || tag === 'select' ? '' : el.value;
    const label = cut(String(el.getAttribute('aria-label') || lab || own.trim() || val || el.placeholder || el.title || el.name || el.id || '').trim().replace(/\\s+/g, ' '), 80);
    let extra = '';
    if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) extra = el.checked ? ' [x]' : ' [ ]';
    else if (el.type === 'password') extra = ' (password)';
    else if (secret) extra = ' (secret)';
    else if ((tag === 'input' || tag === 'textarea') && el.value) extra = ' = "' + cut(String(el.value), 60) + '"';
    else if (tag === 'select') extra = ' = "' + (el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : '') + '" (options: ' + Array.from(el.options).slice(0, 12).map((o) => o.text).join(' | ') + ')';
    return role + ' "' + label + '"' + extra;
  });
}`;

/**
 * Types a secret in the field (`this`) in the same step that checks everything: an https page, the binding's site,
 * a field of the right type in the main document. The value goes straight to the element (without
 * `Input.insertText`, which would go to wherever the focus was, even a cross-origin iframe the page put in the
 * way). The mask goes in before the value: the next frame of the stream and the screenshot already come out with
 * dots, and it comes back if the page removes it (a "show password" button, a class swap).
 */
export const TYPE_SECRET_FN = `function (value, sites, field) {
  const host = location.hostname.toLowerCase().replace(/\\.+$/, "");
  if (location.protocol !== "https:") return { err: "scheme", host };
  const bound = sites.some((p) => p.startsWith("*.") ? host === p.slice(2) || host.endsWith("." + p.slice(2)) : host === p);
  if (!bound) return { err: "domain", host };
  const el = this;
  if (!el.isConnected || el.ownerDocument !== document) return { err: "not_found" };
  const kind = el instanceof HTMLInputElement ? (el.type || "text").toLowerCase() : el.tagName.toLowerCase();
  const fits = el instanceof HTMLInputElement &&
    (field === "password" ? kind === "password" : ["text", "email", "tel", "number", "search", "url"].includes(kind));
  if (!fits) return { err: "field", kind };
  const mask = () => {
    if (el.style.getPropertyValue("-webkit-text-security") !== "disc" || el.style.getPropertyPriority("-webkit-text-security") !== "important")
      el.style.setProperty("-webkit-text-security", "disc", "important");
  };
  mask();
  new MutationObserver(mask).observe(el, { attributes: true, attributeFilter: ["style", "type", "class"] });
  el.scrollIntoView({ block: "center" });
  el.focus();
  if (!globalThis.__vanrSecretFields) globalThis.__vanrSecretFields = new WeakSet();
  globalThis.__vanrSecretFields.add(el);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true };
}`;

export const FRAME_TAGS = "/^(IFRAME|FRAME|OBJECT|EMBED)$/";

/**
 * Text slotted into a component is hit as the component itself. It returns that text, whose way up goes through the
 * slot to the control around it; with the texts of two slots at the same point, the component stays.
 */
export const SLOTTED_FN = `function (x, y) {
  const at = Array.from(this.shadowRoot ? this.childNodes : []).filter((n) => {
    if (n.nodeType !== 3 || !n.assignedSlot) return false;
    const range = document.createRange();
    range.selectNodeContents(n);
    return Array.from(range.getClientRects()).some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
  });
  return new Set(at.map((n) => n.assignedSlot)).size === 1 ? at[0] : this;
}`;

// The control around a node (button, link, field), through slot and shadow root; a label stands for its field.
const CONTROL_OF = `const up = (n) => n.assignedSlot || n.parentElement || (n.getRootNode() instanceof ShadowRoot ? n.getRootNode().host : null);
  const CONTROL = 'button, input, select, textarea, a[href], label, [role=button], [role=link], [role=menuitem], [role=tab], [role=checkbox], [role=switch], [role=option], [contenteditable=""], [contenteditable="true"]';
  const controlOf = (n) => { for (; n && n.nodeType === 1; n = up(n)) if (n.matches(CONTROL)) return (n.tagName === "LABEL" && n.control) || n; return null; };`;

/** The http(s) link a node is in, through slot and shadow root. A label is in its own links only, not in its field's. */
export const LINK_FN = `function () {
  ${CONTROL_OF}
  let a = this;
  while (a && !a.matches("a[href]")) a = up(a);
  return a && /^https?:/i.test(a.href) ? a.href : null;
}`;

/**
 * The control that gets the click (the node itself, without one) if the node at the click point (`this`) gives it to
 * `el`: it is inside it, through slots and components. `was` is the control that was checked there: a component may
 * have more than one, and what decorates one may change.
 */
export const GETS_CLICK_FN = `function (el, check, was) {
  if (!el.isConnected || (check && (!(el instanceof HTMLInputElement) || !/^(checkbox|radio)$/i.test(el.type)))) return null;
  ${CONTROL_OF}
  const node = this.nodeType === 3 ? up(this) : this;
  const control = controlOf(node) || node;
  if (was && control !== was) return null;
  if (check) return node === el || el.contains(node) ||
    (node.closest('label')?.control === el && !node.closest('button,a,input,select,textarea,[role=button]')) ? control : null;
  for (let n = node; n; n = up(n)) if (n === el) return control;
  return node.contains(el) ? control : null;
}`;

/**
 * What the action will hit: the node the runner calls the function on (`this`: the one at the click point, or the
 * action's element) or the focus (going down through open shadow roots). It walks up to the surrounding control
 * (button, link, field), through slot and shadow root, and reports what it says and the form it submits: that of the
 * submit button, or that of the default button when it is Enter in a field, with `formmethod` and `formaction`. The
 * server classifies the action from this; from a text field only the name or the placeholder goes, never the value.
 */
export const DESCRIBE_FN = `function (focus) {
  let raw = this instanceof Node ? this : null;
  if (!raw && focus) {
    raw = document.activeElement;
    while (raw && raw.shadowRoot && raw.shadowRoot.activeElement) raw = raw.shadowRoot.activeElement;
  }
  ${CONTROL_OF}
  if (raw && raw.nodeType === 3) raw = up(raw);
  if (!raw || raw === document.body || raw === document.documentElement) return null;
  const control = !!controlOf(raw);
  const el = controlOf(raw) || raw;
  const tag = el.tagName.toLowerCase();
  const type = tag === "input" || tag === "button" ? String(el.type || "").toLowerCase() : "";
  const textual = (e) => e.tagName === "TEXTAREA" || (e.tagName === "INPUT" && !/^(submit|button|image|reset|checkbox|radio|file|hidden|range|color)$/i.test(e.type));
  const editable = textual(el) || el.isContentEditable;
  ${SHOWN_TEXT}
  const squash = (v) => String(v || "").replace(/\\s+/g, " ").trim().slice(0, 120);
  const labelOf = (e) => (e.labels && e.labels[0] ? e.labels[0].innerText : "");
  const own = tag === "input" ? (editable ? el.placeholder || el.name : labelOf(el) || el.value || el.alt)
    : tag === "select" ? labelOf(el) || el.name
    : editable ? "" : shown(el).trim();
  // Hidden text only names what shows no name at all.
  const label = squash(el.getAttribute("aria-label") || own || el.title || shown(el, true));
  const a = el.closest("a[href]");
  const isSubmit = (b) => (b.tagName === "BUTTON" && b.type === "submit") || (b.tagName === "INPUT" && (b.type === "submit" || b.type === "image"));
  const f = el.form || null;
  let form = null;
  let submits = false;
  if (f) {
    const all = Array.from(f.elements);
    submits = isSubmit(el);
    // Enter in an input that is not a button (text, checkbox, radio, range) submits through the default button.
    const by = submits ? el : tag === "input" ? all.find(isSubmit) || null : null;
    const fields = all.filter(textual);
    const search = f.getAttribute("role") === "search" || !!f.closest("search, [role=search]") ||
      fields.some((e) => e.type === "search") ||
      (fields.length === 1 && fields[0].tagName === "INPUT" && /^(q|query|search|s|k|keywords?|busca|pesquisa|termo)$/i.test(fields[0].name || ""));
    form = {
      method: String((by && by.hasAttribute("formmethod") ? by.formMethod : f.method) || "get").toLowerCase(),
      action: by && by.hasAttribute("formaction") ? by.formAction : f.action,
      search,
    };
  }
  return { tag, type: type || null, role: el.getAttribute("role"), label, href: a && /^https?:/i.test(a.href) ? a.href : null, form, submits, editable, control };
}`;

/** Fingerprint of the element and its document's addresses: what the server checked is what the runner hits. */
export const fingerprintOf = (route: string[], el: ElementFacts | null) =>
  createHash("sha256")
    .update(JSON.stringify([route, el]))
    .digest("base64url");
