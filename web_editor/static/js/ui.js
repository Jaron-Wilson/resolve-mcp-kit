// Small shared UI pieces: number fields you drag to change (double-click to type), a context menu, toasts, dialogs.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k === "html") e.innerHTML = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}

// A scrubbable number: drag left/right to change, Shift for fine, double-click to type, Alt+click or the reset
// handler to go back to the default.
export function scrub({ get, set, step = 0.01, min = -Infinity, max = Infinity, digits = 2, def = null, commit,
  title = "", format }) {
  const s = el("div", { class: "scrub", title: title || "Drag to change, double-click to type" });
  const show = () => {
    if (s.classList.contains("editing")) return;
    const v = get();
    s.textContent = format ? format(v) : Number(v).toFixed(digits);
  };
  let start = null;
  s.addEventListener("pointerdown", (e) => {
    if (s.classList.contains("editing") || e.button !== 0) return;
    if (e.altKey && def !== null) { set(def); show(); commit && commit(); return; }
    start = { x: e.clientX, v: get(), moved: false };
    s.setPointerCapture(e.pointerId);
  });
  s.addEventListener("pointermove", (e) => {
    if (!start) return;
    const dx = e.clientX - start.x;
    if (Math.abs(dx) > 1) start.moved = true;
    const k = e.shiftKey ? 0.1 : 1;
    const v = Math.min(max, Math.max(min, start.v + dx * step * k));
    set(v);
    show();
  });
  s.addEventListener("pointerup", () => {
    if (start && start.moved && commit) commit();
    start = null;
  });
  s.addEventListener("dblclick", () => {
    s.classList.add("editing");
    const inp = el("input", { value: Number(get()).toFixed(digits) });
    s.textContent = "";
    s.append(inp);
    inp.focus();
    inp.select();
    const done = (ok) => {
      if (ok) {
        const v = parseFloat(inp.value);
        if (Number.isFinite(v)) { set(Math.min(max, Math.max(min, v))); commit && commit(); }
      }
      s.classList.remove("editing");
      show();
    };
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") done(true);
      if (e.key === "Escape") done(false);
    });
    inp.addEventListener("blur", () => done(true));
  });
  s.refresh = show;
  show();
  return s;
}

let menuClose = null;
let menuOnClose = null;
export function contextMenu(x, y, items, onClose) {
  const m = $("#menu");
  hideMenu();
  menuOnClose = onClose || null;
  m.innerHTML = "";
  for (const it of items) {
    if (it === "-") { m.append(el("div", { class: "sep" })); continue; }
    const cls = [it.off ? "off" : "", it.checked ? "checked" : ""].filter(Boolean).join(" ");
    const row = el("div", { class: cls, title: it.title || null, onclick: () => { if (it.off) return; hideMenu(); it.run && it.run(); } },
      it.label, it.key ? el("span", {}, it.key) : null);
    if (it.swatch) row.prepend(el("i", { class: "sw", style: `background:${it.swatch}` }));
    m.append(row);
  }
  m.classList.remove("hidden");
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, innerWidth - r.width - 4)}px`;
  m.style.top = `${Math.min(y, innerHeight - r.height - 4)}px`;
  setTimeout(() => {
    menuClose = (e) => { if (!m.contains(e.target) && !e.target.closest("[data-menu]")) hideMenu(); };
    document.addEventListener("pointerdown", menuClose);
  });
}

export function hideMenu() {
  $("#menu").classList.add("hidden");
  if (menuClose) document.removeEventListener("pointerdown", menuClose);
  menuClose = null;
  if (menuOnClose) { const f = menuOnClose; menuOnClose = null; f(); }
}

let toastT = 0;
export function toast(msg, ms = 2600) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.add("hidden"), ms);
}

export function dialog(title, build) {
  const back = el("div", { class: "dialog-back" });
  const box = el("div", { class: "dialog" }, el("h3", {}, title));
  back.append(box);
  const close = () => back.remove();
  back.addEventListener("pointerdown", (e) => { if (e.target === back) close(); });
  build(box, close);
  document.body.append(back);
  return close;
}

export function menuOpen() {
  return !$("#menu").classList.contains("hidden");
}

export function timecode(frame, fps, startHour = 1) {
  const f = Math.max(0, Math.round(frame));
  const r = Math.round(fps);
  const ff = f % r;
  const total = Math.floor(f / r);
  const s = total % 60, m = Math.floor(total / 60) % 60, h = Math.floor(total / 3600) + startHour;
  const p = (n) => String(n).padStart(2, "0");
  return `${p(h)}:${p(m)}:${p(s)}:${p(ff)}`;
}
