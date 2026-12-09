// Customizable keyboard shortcuts: action list, defaults, and key-combo helpers.
export type ActionId = "switcher" | "newTab" | "closeTab" | "nextTab" | "prevTab" | "newFile" | "newFolder" | "rename" | "delete" | "open" | "save" | "cycle" | "cycleBack" | "sync" | "sidebar" | "back" | "forward";

export const ACTIONS: { id: ActionId; label: string; def: string }[] = [
  { id: "open", label: "Open file", def: "Ctrl+O" },
  { id: "switcher", label: "Go to file", def: "Ctrl+P" },
  { id: "newTab", label: "New untitled document", def: "Ctrl+T" },
  { id: "closeTab", label: "Close tab", def: "Ctrl+W" },
  { id: "nextTab", label: "Next tab", def: "Ctrl+Tab" },
  { id: "prevTab", label: "Previous tab", def: "Ctrl+Shift+Tab" },
  { id: "newFile", label: "New file", def: "Ctrl+N" },
  { id: "newFolder", label: "New folder", def: "Ctrl+Shift+N" },
  { id: "rename", label: "Rename file / folder", def: "F2" },
  { id: "delete", label: "Delete file / folder", def: "Delete" },
  { id: "save", label: "Save", def: "Ctrl+S" },
  { id: "cycle", label: "Cycle view", def: "Ctrl+E" },
  { id: "cycleBack", label: "Cycle view backwards", def: "Ctrl+Shift+E" },
  { id: "sync", label: "Sync scrolling", def: "Alt+S" },
  { id: "sidebar", label: "Sidebar", def: "Ctrl+B" },
  { id: "back", label: "Back", def: "Alt+ArrowLeft" },
  { id: "forward", label: "Forward", def: "Alt+ArrowRight" },
];

const PRETTY: Record<string, string> = { ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓", Plus: "+", Escape: "Esc" };
export const prettyKey = (k: string) => PRETTY[k] ?? k;
/** "Ctrl+Shift+E" -> ["Ctrl", "Shift", "E"] */
export const parts = (combo: string) => combo.split("+").map((p) => (p === "" ? "+" : p)).filter(Boolean);

/** Turn a keydown event into a combo string like "Ctrl+Shift+E" (null while only a modifier is held). */
export function comboFromEvent(e: KeyboardEvent): string | null {
  let k: string;
  if (/^Key[A-Z]$/.test(e.code)) k = e.code.slice(3);        // layout-independent letters
  else if (/^Digit\d$/.test(e.code)) k = e.code.slice(5);
  else k = e.key;
  if (["Control", "Shift", "Alt", "Meta", "Dead", "Unidentified"].includes(k)) return null;
  if (k === " ") k = "Space";
  if (k === "+") k = "Plus";
  if (k.length === 1) k = k.toUpperCase();
  const mods: string[] = [];
  if (e.ctrlKey || e.metaKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  return [...mods, k].join("+");
}

const RESERVED = ["Ctrl+C", "Ctrl+V", "Ctrl+X", "Ctrl+Z", "Ctrl+Y", "Ctrl+A", "Ctrl+Shift+Z"];
/** Returns an error message, or null when the combo is acceptable. */
export function validate(combo: string): string | null {
  if (RESERVED.includes(combo)) return `${combo} is reserved for editing`;
  const hasMod = /^(Ctrl|Alt)\+/.test(combo) || combo.startsWith("Shift+") && /\+F\d+$/.test(combo);
  if (!hasMod && !/^F\d+$/.test(combo) && combo !== "Delete") return "Include Ctrl or Alt so it doesn't clash with typing";
  return null;
}
