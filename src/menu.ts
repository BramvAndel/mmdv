// Tiny custom context menu. Items never take focus, so cut/copy/paste still act on the editor under the cursor.
export type MenuItem =
  | "sep"
  | { heading: string }
  | { title: string; icon?: string } // names what the menu is about (e.g. the file you right-clicked)
  | { label: string; icon?: string; hint?: string; disabled?: boolean; checked?: boolean; run: () => void };

const ICONS: Record<string, string> = {
  cut: '<circle cx="4.5" cy="11.5" r="1.8"/><circle cx="11.5" cy="11.5" r="1.8"/><path d="M5.6 10L11 2.5M10.4 10L5 2.5"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.2"/><path d="M10.5 5.5V3.7a1.2 1.2 0 0 0-1.2-1.2H3.7a1.2 1.2 0 0 0-1.2 1.2v5.6a1.2 1.2 0 0 0 1.2 1.2h1.8"/>',
  paste: '<rect x="3" y="3.5" width="10" height="10" rx="1.2"/><path d="M6 3.5V2.6h4v.9M5.8 8h4.4M5.8 10.5h3"/>',
  selectall: '<rect x="2.5" y="2.5" width="11" height="11" rx="1.2" stroke-dasharray="2 2"/><path d="M5.5 8h5"/>',
  save: '<path d="M3 3.2A.7.7 0 0 1 3.7 2.5h6.8L13.5 5.5v7.3a.7.7 0 0 1-.7.7H3.7a.7.7 0 0 1-.7-.7z"/><path d="M5.2 2.7v3h4.5v-3M5.2 13.3V9.2h5.6v4.1"/>',
  preview: '<path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="1.8"/>',
  split: '<rect x="2" y="3" width="12" height="10" rx="1.2"/><path d="M8 3v10"/>',
  source: '<path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5"/>',
  sync: '<path d="M2.5 6h9M9.5 3.5L12 6l-2.5 2.5M13.5 10h-9M6.5 7.5L4 10l2.5 2.5"/>',
  sidebar: '<rect x="2" y="3" width="12" height="10" rx="1.2"/><path d="M6 3v10"/>',
  file: '<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/>',
  folder: '<path d="M2 4.7A1.2 1.2 0 0 1 3.2 3.5h2.6l1.3 1.5h5.7A1.2 1.2 0 0 1 14 6.2v5.6a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8z"/>',
  newfile: '<path d="M4 2.5h4.5l3 3V8M4 2.5v11h4"/><path d="M8.5 2.5v3h3"/><path d="M11.5 10.5v4M9.5 12.5h4"/>',
  newfolder: '<path d="M2 4.7A1.2 1.2 0 0 1 3.2 3.5h2.6l1.3 1.5h5.7A1.2 1.2 0 0 1 14 6.2V8M2 4.7v7.1A1.2 1.2 0 0 0 3.2 13H8"/><path d="M12 10v4M10 12h4"/>',
  rename: '<path d="M10.5 3.5l2 2M3 13l.5-2.6 7-7 2.1 2.1-7 7z"/>',
  trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2M6.8 7v4M9.2 7v4"/>',
  settings: '<path d="M2.5 5h4M9.5 5h4M2.5 11h2M7.5 11h6"/><circle cx="8" cy="5" r="1.5"/><circle cx="6" cy="11" r="1.5"/>',
  link: '<path d="M6.8 9.2a2.5 2.5 0 0 0 3.5 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-.6.6M9.2 6.8a2.5 2.5 0 0 0-3.5 0l-2 2a2.5 2.5 0 0 0 3.5 3.5l.6-.6"/>',
};

let el: HTMLDivElement | null = null;
let off: (() => void) | null = null;

export function closeMenu() {
  off?.(); off = null;
  const m = el; el = null;
  if (!m) return;
  m.classList.add("closing"); // short fade-out, then remove
  setTimeout(() => m.remove(), 110);
}

export function showMenu(x: number, y: number, items: MenuItem[]) {
  closeMenu();
  const menu = document.createElement("div");
  menu.id = "ctx"; menu.setAttribute("role", "menu");
  type Row = Exclude<MenuItem, "sep" | { heading: string } | { title: string; icon?: string }>;
  const rows: { item: Row; node: HTMLElement }[] = [];
  for (const item of items) {
    if (item === "sep") { const s = document.createElement("div"); s.className = "sep"; menu.append(s); continue; }
    if ("title" in item) {
      const t = document.createElement("div"); t.className = "ttl";
      const ic = document.createElement("span"); ic.className = "ic";
      if (item.icon && ICONS[item.icon]) ic.innerHTML = `<svg viewBox="0 0 16 16">${ICONS[item.icon]}</svg>`;
      const nm = document.createElement("span"); nm.className = "nm"; nm.textContent = item.title; nm.title = item.title;
      t.append(ic, nm); menu.append(t); continue;
    }
    if ("heading" in item) { const h = document.createElement("div"); h.className = "hd"; h.textContent = item.heading; menu.append(h); continue; }
    const b = document.createElement("div");
    b.className = "mi"; b.setAttribute("role", "menuitem");
    if (item.disabled) b.classList.add("disabled");
    if (item.checked) b.classList.add("checked");
    const ic = document.createElement("span"); ic.className = "ic";
    if (item.icon && ICONS[item.icon]) ic.innerHTML = `<svg viewBox="0 0 16 16">${ICONS[item.icon]}</svg>`;
    const lb = document.createElement("span"); lb.className = "lb"; lb.textContent = item.label;
    b.append(ic, lb);
    if (item.checked) { const ck = document.createElement("span"); ck.className = "ck"; b.append(ck); }
    if (item.hint) {
      const h = document.createElement("span"); h.className = "hint";
      for (const k of item.hint.split("+")) { const c = document.createElement("kbd"); c.textContent = k; h.append(c); }
      b.append(h);
    }
    menu.append(b); rows.push({ item, node: b });
  }
  const lens = document.createElement("div"); lens.className = "lens"; menu.prepend(lens); // one highlight that glides between rows
  document.body.append(menu); el = menu;

  // keep it on screen: the window can extend past the work area (taskbar, off-screen edges), so limit to both
  const r = { width: menu.offsetWidth, height: menu.offsetHeight }; // layout size: the open animation scales getBoundingClientRect
  const sc = screen as Screen & { availLeft?: number; availTop?: number };
  const clientLeft = window.screenX + (outerWidth - innerWidth) / 2, clientTop = window.screenY + (outerHeight - innerHeight);
  const maxRight = Math.min(innerWidth, (sc.availLeft ?? 0) + sc.availWidth - clientLeft) - 10;
  const maxBottom = Math.min(innerHeight, (sc.availTop ?? 0) + sc.availHeight - clientTop) - 10;
  const left = Math.max(4, Math.min(x, maxRight - r.width)), top = Math.max(4, Math.min(y, maxBottom - r.height));
  menu.style.left = left + "px"; menu.style.top = top + "px";
  menu.style.transformOrigin = `${left < x ? "right" : "left"} ${top < y ? "bottom" : "top"}`;

  let active = -1;
  const enabled = () => rows.map((_, i) => i).filter((i) => !rows[i].item.disabled);
  const setActive = (i: number) => {
    const was = active; active = i;
    rows.forEach((row, j) => row.node.classList.toggle("active", j === i));
    if (i < 0) { lens.style.opacity = "0"; return; }
    const n = rows[i].node;
    if (was < 0) lens.style.transition = "none"; // appear in place instead of sliding in from the last position
    lens.style.height = n.offsetHeight + "px";
    lens.style.transform = `translateY(${n.offsetTop}px)`;
    if (was < 0) { void lens.offsetWidth; lens.style.transition = ""; }
    lens.style.opacity = "1";
  };
  const choose = (i: number) => { const { item } = rows[i]; if (item.disabled) return; closeMenu(); item.run(); };
  rows.forEach((row, i) => {
    row.node.addEventListener("mousemove", () => { if (!row.item.disabled && active !== i) setActive(i); });
    row.node.addEventListener("click", () => choose(i));
  });
  menu.addEventListener("mouseleave", () => setActive(-1));
  menu.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in the editor
  rows.forEach((row, i) => row.node.style.setProperty("--d", Math.min(i, 9) * 14 + "ms")); // items settle in one after another

  const onDown = (e: Event) => { if (!menu.contains(e.target as Node)) closeMenu(); };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(); return; }
    const en = enabled();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); e.stopPropagation();
      const pos = en.indexOf(active), n = en.length;
      setActive(en[pos < 0 ? (e.key === "ArrowDown" ? 0 : n - 1) : (pos + (e.key === "ArrowDown" ? 1 : -1) + n) % n]);
    } else if (e.key === "Enter" && active >= 0) { e.preventDefault(); e.stopPropagation(); choose(active); }
    else if (e.key.length === 1 || e.key === "Tab") closeMenu();
  };
  const close = () => closeMenu();
  window.addEventListener("pointerdown", onDown, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("blur", close);
  window.addEventListener("resize", close);
  window.addEventListener("wheel", close, { passive: true });
  off = () => {
    window.removeEventListener("pointerdown", onDown, true); window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("blur", close); window.removeEventListener("resize", close); window.removeEventListener("wheel", close);
  };
}
