import { Crepe } from "@milkdown/crepe";
import { replaceAll } from "@milkdown/kit/utils";
import "@milkdown/crepe/theme/common/style.css";
import { EditorView, basicSetup } from "codemirror";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

// grayscale highlighting for the source pane; every shade stays readable on the dark background
const grayHighlight = HighlightStyle.define([
  { tag: [t.heading, t.strong], color: "var(--hl-hi)", fontWeight: "700" },
  { tag: t.emphasis, color: "var(--hl-1)", fontStyle: "italic" },
  { tag: t.strikethrough, color: "var(--hl-2)", textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--hl-3)" },
  { tag: t.link, textDecoration: "underline" },
  { tag: [t.processingInstruction, t.meta, t.contentSeparator, t.angleBracket, t.punctuation], color: "var(--hl-4)" },
  { tag: [t.tagName, t.attributeName], color: "var(--hl-5)" },
  { tag: [t.attributeValue, t.string], color: "var(--hl-6)" },
  { tag: [t.monospace, t.quote, t.comment], color: "var(--hl-7)" },
  { tag: [t.keyword, t.atom, t.number, t.bool], color: "var(--hl-8)" },
]);
import { editorViewCtx } from "@milkdown/kit/core";
import { TextSelection } from "@milkdown/kit/prose/state";
import "./style.css";
import { showMenu, type MenuItem } from "./menu";
import { ACTIONS, type ActionId, comboFromEvent, parts, prettyKey, validate } from "./keys";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
type Mode = "preview" | "split" | "source";

let text = "";
let handle: Writer | null = null;
let dirty = false;
let saveTimer: number | undefined;
let syncing = false;
let quietUntil = 0; // ignore the preview's delayed echo after we set its content ourselves
const quiet = () => (quietUntil = Date.now() + 600);

const settings = { autosave: false, sideOpen: true, sidePos: "left" as "left" | "right", sideWidth: 230, splitRatio: 0.5, syncScroll: true, keys: {} as Partial<Record<ActionId, string>>, theme: "dark" as "light" | "dark" | "system", mode: "preview" as Mode, ...JSON.parse(localStorage.getItem("mmdv") || "{}") };
const persist = () => localStorage.setItem("mmdv", JSON.stringify(settings));

// --- editors ---
const crepe = new Crepe({
  root: $("preview"),
  defaultValue: text,
  features: { [Crepe.Feature.Latex]: false, [Crepe.Feature.ImageBlock]: false },
});
crepe.on((l) => l.markdownUpdated((_, md) => { if (!syncing && Date.now() > quietUntil && md !== text) changed(md, "preview"); }));

const cm = new EditorView({
  parent: $("source"),
  state: EditorState.create({
    doc: text,
    extensions: [basicSetup, syntaxHighlighting(grayHighlight), markdown(), EditorView.lineWrapping,
      EditorView.updateListener.of((u) => { if (u.docChanged && !syncing) changed(u.state.doc.toString(), "source"); })],
  }),
});

function changed(md: string, from: "preview" | "source") {
  text = md;
  syncing = true;
  if (from === "preview") cm.dispatch({ changes: { from: 0, to: cm.state.doc.length, insert: md } });
  else { quiet(); crepe.editor.action(replaceAll(md)); }
  syncing = false;
  requestAnimationFrame(() => syncFrom(from));
  setDirty(true);
  if (!dirty) clearTimeout(saveTimer); // typed back to the saved text: nothing to write
  else if (settings.autosave && canWrite) { clearTimeout(saveTimer); saveTimer = window.setTimeout(save, 1000); }
}

function hideEmpty() { $("empty").hidden = true; document.body.classList.remove("no-doc"); placeThumbNow(); }

function load(md: string) {
  hideEmpty();
  text = md;
  syncing = true;
  cm.dispatch({ changes: { from: 0, to: cm.state.doc.length, insert: md } });
  quiet();
  crepe.editor.action(replaceAll(md));
  syncing = false;
  setDirty(false);
}

// --- file ---
let savedText = ""; // what is on disk (or was loaded); "unsaved" simply means the text differs from this, so undoing back to it clears the dot
/** pass false right after loading/saving `snap` (default: the current text) */
function setDirty(d: boolean, snap = text) { if (!d) savedText = snap; dirty = d && text !== savedText; $("dirty").hidden = !dirty; }

const hasFS = "showOpenFilePicker" in window;
const isTauri = "__TAURI_INTERNALS__" in window;
const canWrite = isTauri || hasFS; // can we write back to the original file?
let fileName = "untitled.md";

type Writer = { write: (t: string) => Promise<void> };
const fsWriter = (h: any): Writer => ({
  write: async (t) => { const w = await h.createWritable(); await w.write(t); await w.close(); },
});
const tauriInvoke = async <T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> =>
  (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);
const pathWriter = (path: string): Writer => ({ write: (t) => tauriInvoke("write_text", { path, text: t }) });
const baseName = (p: string) => p.split(/[\\/]/).pop()!;
const MD_FILTER = [{ name: "Markdown", extensions: ["md", "markdown", "txt"] }];

async function openFilePath(path: string) {
  if (!(await leaveOk())) return;
  const t = await tauriInvoke<string>("read_text", { path });
  handle = pathWriter(path);
  currentPath = null;
  fileName = baseName(path);
  $("name").textContent = fileName;
  load(t);
}

function pickViaInput(): Promise<File | null> {
  return new Promise((res) => {
    const i = document.createElement("input");
    i.type = "file";
    i.accept = ".md,.markdown,.txt,text/markdown,text/plain";
    i.onchange = () => res(i.files?.[0] ?? null);
    i.oncancel = () => res(null);
    i.click();
  });
}

async function open() {
  sel = null; markSel();
  try {
    if (isTauri) {
      const { open: pick } = await import("@tauri-apps/plugin-dialog");
      const p = await pick({ multiple: false, filters: MD_FILTER });
      if (typeof p === "string") await openFilePath(p);
      return;
    }
    let file: File | null;
    if (hasFS) {
      const [h] = await (window as any).showOpenFilePicker({
        types: [{ description: "Markdown", accept: { "text/markdown": [".md", ".markdown", ".txt"] } }],
      });
      handle = fsWriter(h);
      file = await h.getFile();
    } else {
      file = await pickViaInput();
      handle = null; // no write access without the File System Access API
    }
    if (!file) return;
    currentPath = null;
    fileName = file.name;
    $("name").textContent = fileName;
    load(await file.text());
  } catch (e) {
    if ((e as DOMException).name !== "AbortError") { console.error(e); alert("Could not open file: " + e); }
  }
}

function download() {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(a.href);
  setDirty(false);
}

async function save() {
  clearTimeout(saveTimer);
  if (!canWrite) { download(); return; }
  try {
    if (!handle) {
      if (isTauri) {
        const { save: pickSave } = await import("@tauri-apps/plugin-dialog");
        const p = await pickSave({ defaultPath: fileName, filters: MD_FILTER });
        if (!p) return;
        handle = pathWriter(p);
        fileName = baseName(p);
      } else {
        const h = await (window as any).showSaveFilePicker({ suggestedName: fileName,
          types: [{ description: "Markdown", accept: { "text/markdown": [".md"] } }] });
        handle = fsWriter(h);
        fileName = h.name;
      }
      $("name").textContent = fileName;
    }
    const snap = text;
    await handle.write(snap);
    setDirty(false, snap);
  } catch (e) {
    if ((e as DOMException).name !== "AbortError") { console.error(e); alert("Could not save file: " + e); }
  }
}

// --- folder & links ---
type Entry = { getText: () => Promise<string>; writer?: Writer };
let files = new Map<string, Entry>();
let currentPath: string | null = null;
const history: string[] = [];
const fwd: string[] = [];
const MD = /\.(md|markdown)$/i;

async function walk(dir: any, prefix: string) {
  for await (const [name, h] of dir.entries()) {
    if (name.startsWith(".") || name === "node_modules") continue;
    if (h.kind === "directory") await walk(h, prefix + name + "/");
    else if (MD.test(name)) files.set(prefix + name, { getText: async () => (await h.getFile()).text(), writer: fsWriter(h) });
  }
}

function pickFolderViaInput(): Promise<FileList | null> {
  return new Promise((res) => {
    const i = document.createElement("input");
    i.type = "file";
    (i as any).webkitdirectory = true;
    i.onchange = () => res(i.files);
    i.oncancel = () => res(null);
    i.click();
  });
}

async function folderEntries(dir: string): Promise<Map<string, Entry>> {
  root = { kind: "tauri", path: dir };
  const rels = await tauriInvoke<string[]>("list_md", { dir });
  const m = new Map<string, Entry>();
  for (const r of rels) {
    const full = dir.replace(/[\\/]+$/, "") + "/" + r;
    m.set(r, { getText: () => tauriInvoke<string>("read_text", { path: full }), writer: pathWriter(full) });
  }
  return m;
}

async function showFolder() {
  emptyDirs.clear(); pending = null;
  renderTree();
  history.length = 0;
  fwd.length = 0;
  const first = [...files.keys()].sort().find((p) => /(^|\/)readme\.md$/i.test(p)) ?? [...files.keys()].sort()[0];
  currentPath = null;
  if (first) await openPath(first, "none");
}

async function openFolder() {
  try {
    const next = new Map<string, Entry>();
    if (isTauri) {
      const { open: pick } = await import("@tauri-apps/plugin-dialog");
      const dir = await pick({ directory: true, multiple: false });
      if (typeof dir !== "string") return;
      files = await folderEntries(dir);
    } else if (hasFS) {
      const dir = await (window as any).showDirectoryPicker({ mode: "readwrite" });
      root = { kind: "fs", handle: dir };
      files = next;
      await walk(dir, "");
    } else {
      const list = await pickFolderViaInput();
      if (!list) return;
      root = null; // read-only fallback: nothing to create files in
      for (const f of Array.from(list)) {
        const path = f.webkitRelativePath.split("/").slice(1).join("/");
        if (MD.test(path) && !path.split("/").some((p) => p.startsWith(".") || p === "node_modules"))
          next.set(path, { getText: () => f.text() });
      }
      files = next;
    }
    await showFolder();
  } catch (e) {
    if ((e as DOMException).name !== "AbortError") { console.error(e); alert("Could not open folder: " + e); }
  }
}

// --- creating files & folders (sidebar) ---
type Root = { kind: "tauri"; path: string } | { kind: "fs"; handle: any } | null;
let root: Root = null;                      // where new files/folders get written (null = read-only)
const emptyDirs = new Set<string>();        // folders created here that have no markdown yet, so the tree can still show them
let pending: { dir: string; kind: "file" | "folder" } | null = null; // the inline "name it" row
let pendingValue = "", pendingErr = "", rendering = false;

const joinPath = (dir: string, name: string) => (dir ? dir + "/" + name : name);
function validateName(n: string): string | null {
  if (/[\\/:*?"<>|]/.test(n)) return 'A name can\'t contain \\ / : * ? " < > |';
  if (n === "." || n === ".." || /[. ]$/.test(n)) return "That name isn't allowed";
  return null;
}
async function dirHandle(rel: string, create: boolean) {
  let h = (root as { handle: any }).handle;
  for (const part of rel.split("/").filter(Boolean)) h = await h.getDirectoryHandle(part, { create });
  return h;
}
function startNew(dir: string, kind: "file" | "folder") {
  if (!root) return;
  if (!settings.sideOpen) { settings.sideOpen = true; persist(); applySide(); }
  const parts = dir.split("/").filter(Boolean);
  for (let i = 1; i <= parts.length; i++) collapsed.delete(parts.slice(0, i).join("/"));
  saveCollapsed();
  renaming = null; pending = { dir, kind }; pendingValue = ""; pendingErr = "";
  renderTree();
}
function cancelNew() { if (!pending) return; pending = null; pendingErr = ""; renderTree(); }
async function commitNew(raw: string) {
  if (!pending || !root) return;
  const { dir, kind } = pending;
  let name = raw.trim();
  if (!name) { cancelNew(); return; }
  const fail = (msg: string) => { pendingValue = raw; pendingErr = msg; renderTree(); };
  const bad = validateName(name);
  if (bad) return fail(bad);
  if (kind === "file" && !MD.test(name)) name += ".md";
  const rel = joinPath(dir, name), low = rel.toLowerCase();
  try {
    if (kind === "file") {
      if ([...files.keys()].some((k) => k.toLowerCase() === low)) return fail(`“${name}” already exists`);
      if (!(await leaveOk())) return;
      let entry: Entry;
      if (root.kind === "tauri") {
        const full = root.path.replace(/[\\/]+$/, "") + "/" + rel;
        await tauriInvoke("create_file", { path: full });
        entry = { getText: () => tauriInvoke<string>("read_text", { path: full }), writer: pathWriter(full) };
      } else {
        const d = await dirHandle(dir, true);
        try { await d.getFileHandle(name); return fail(`“${name}” already exists`); } catch (e) { if ((e as DOMException).name !== "NotFoundError") throw e; }
        const h = await d.getFileHandle(name, { create: true });
        entry = { getText: async () => (await h.getFile()).text(), writer: fsWriter(h) };
      }
      files.set(rel, entry);
      pending = null; pendingErr = "";
      renderTree();
      await openPath(rel);
    } else {
      if ([...files.keys()].some((k) => k.toLowerCase().startsWith(low + "/")) || [...emptyDirs].some((k) => k.toLowerCase() === low))
        return fail(`“${name}” already exists`);
      if (root.kind === "tauri") await tauriInvoke("create_dir", { path: root.path.replace(/[\\/]+$/, "") + "/" + rel });
      else {
        const d = await dirHandle(dir, true);
        try { await d.getDirectoryHandle(name); return fail(`“${name}” already exists`); } catch (e) { if ((e as DOMException).name !== "NotFoundError") throw e; }
        await d.getDirectoryHandle(name, { create: true });
      }
      emptyDirs.add(rel); collapsed.delete(rel); saveCollapsed();
      pending = null; pendingErr = "";
      renderTree();
    }
  } catch (e) { fail(String((e as Error).message ?? e)); }
}


// --- renaming files & folders ---
let renaming: { path: string; isDir: boolean } | null = null; // the sidebar row that is currently an input
let renameValue = "", renameErr = "";
function startRename(path: string, isDir: boolean) {
  if (!root) return;
  if (!settings.sideOpen) { settings.sideOpen = true; persist(); applySide(); }
  const parts = path.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) collapsed.delete(parts.slice(0, i).join("/"));
  saveCollapsed();
  pending = null; renaming = { path, isDir }; renameValue = path.split("/").pop()!; renameErr = "";
  renderTree();
}
function cancelRename() { if (!renaming) return; renaming = null; renameErr = ""; renderTree(); }

/** moves one file/folder handle to a new name inside the same folder (native move where the browser has it, else copy + delete) */
async function fsMove(d: any, oldName: string, name: string, isDir: boolean) {
  const target = isDir ? await d.getDirectoryHandle(oldName) : await d.getFileHandle(oldName);
  if (typeof target.move === "function") { try { await target.move(name); return; } catch { /* fall back to copying */ } }
  let sn: Snap;
  try { sn = await snapshot(target, { left: SNAP_LIMIT }); }
  catch (e) { throw new Error((e as Error).message === "too-big" ? "This is too large to rename in the browser" : String(e)); }
  sn.name = name;
  await restoreSnap(d, sn);
  await d.removeEntry(oldName, { recursive: true });
}

/** renames `rel` to `newRel` (same parent) on disk and brings every piece of state in line */
async function moveEntry(rel: string, newRel: string, isDir: boolean) {
  if (!root) return;
  const oldName = rel.split("/").pop()!, name = newRel.split("/").pop()!, parent = rel.split("/").slice(0, -1).join("/");
  if (root.kind === "tauri") {
    const base = root.path.replace(/[\\/]+$/, "") + "/";
    await tauriInvoke("rename_path", { from: base + rel, to: base + newRel });
  } else {
    const d = await dirHandle(parent, false);
    const caseOnly = oldName.toLowerCase() === name.toLowerCase();
    if (!caseOnly) { // never overwrite something that isn't shown in the tree (e.g. a non-markdown file)
      let exists = false;
      try { await d.getFileHandle(name); exists = true; } catch { /* free */ }
      try { await d.getDirectoryHandle(name); exists = true; } catch { /* free */ }
      if (exists) throw new Error(`“${name}” already exists`);
    }
    if (caseOnly) { const tmp = name + ".mmdv-rename"; await fsMove(d, oldName, tmp, isDir); await fsMove(d, tmp, name, isDir); }
    else await fsMove(d, oldName, name, isDir);
  }
  const mv = (p: string) => (p === rel ? newRel : p.startsWith(rel + "/") ? newRel + p.slice(rel.length) : p);
  const hit = (p: string) => p === rel || p.startsWith(rel + "/");
  for (const arr of [history, fwd]) for (let i = 0; i < arr.length; i++) arr[i] = mv(arr[i]);
  const dirs = [...emptyDirs].map(mv); emptyDirs.clear(); dirs.forEach((x) => emptyDirs.add(x));
  const col = [...collapsed].map(mv); collapsed.clear(); col.forEach((x) => collapsed.add(x)); saveCollapsed();
  if (sel) { sel = { dir: mv(sel.dir), item: sel.item && { ...sel.item, path: mv(sel.item.path) } }; }
  const wasCur = currentPath !== null && hit(currentPath);
  if (root.kind === "tauri") files = await folderEntries(root.path);
  else { files = new Map(); await walk(root.handle, ""); }
  if (isDir && ![...files.keys()].some((k) => k.startsWith(newRel + "/"))) emptyDirs.add(newRel); // still show a folder without markdown
  if (wasCur) { // keep the open document (and any unsaved edits) but point it at the renamed file
    currentPath = mv(currentPath!);
    handle = files.get(currentPath)?.writer ?? null;
    fileName = currentPath.split("/").pop()!;
    $("name").textContent = currentPath;
  }
  renderTree();
}

async function commitRename(raw: string) {
  if (!renaming || !root) return;
  const { path: rel, isDir } = renaming;
  const old = rel.split("/").pop()!, parent = rel.split("/").slice(0, -1).join("/");
  let name = raw.trim();
  if (!name || name === old) { cancelRename(); return; }
  const fail = (msg: string) => { renameValue = raw; renameErr = msg; renderTree(); };
  const bad = validateName(name);
  if (bad) return fail(bad);
  if (!isDir && !MD.test(name)) name += ".md";
  if (name === old) { cancelRename(); return; }
  const newRel = joinPath(parent, name), low = newRel.toLowerCase();
  if (low !== rel.toLowerCase() &&
      ([...files.keys()].some((k) => k.toLowerCase() === low || k.toLowerCase().startsWith(low + "/")) || [...emptyDirs].some((k) => k.toLowerCase() === low)))
    return fail(`“${name}” already exists`);
  try {
    await moveEntry(rel, newRel, isDir);
    renaming = null; renameErr = "";
    renderTree();
    const undo = async () => {
      try { await moveEntry(newRel, rel, isDir); toast(`Renamed back to “${old}”`); }
      catch (e) { toast("Could not undo the rename: " + String((e as Error).message ?? e)); }
    };
    undoStack.push({ run: undo });
    toast(`Renamed “${old}” to “${name}”`, () => { const i = undoStack.findIndex((u) => u.run === undo); if (i >= 0) undoStack.splice(i, 1); undo(); });
  } catch (e) { fail(String((e as Error).message ?? e)); }
}

// --- deleting files & folders, with undo ---
// Desktop app: items go to the Recycle Bin and Ctrl+Z restores them. Browser: removed for real, but kept in memory so Ctrl+Z can bring them back.
type Snap = { name: string; data?: ArrayBuffer; kids?: Snap[] };
const SNAP_LIMIT = 100 * 1024 * 1024;
async function snapshot(h: any, budget: { left: number }): Promise<Snap> {
  if (h.kind === "file") {
    const buf = await (await h.getFile()).arrayBuffer();
    if ((budget.left -= buf.byteLength) < 0) throw new Error("too-big");
    return { name: h.name, data: buf };
  }
  const kids: Snap[] = [];
  for await (const [, c] of h.entries()) kids.push(await snapshot(c, budget));
  return { name: h.name, kids };
}
async function restoreSnap(parent: any, sn: Snap) {
  if (sn.data) {
    const w = await (await parent.getFileHandle(sn.name, { create: true })).createWritable();
    await w.write(sn.data); await w.close();
  } else {
    const d = await parent.getDirectoryHandle(sn.name, { create: true });
    for (const k of sn.kids!) await restoreSnap(d, k);
  }
}

const undoStack: { run: () => Promise<void> }[] = [];
let toastTimer = 0;
function toast(msg: string, undo?: () => void) {
  const t = $("toast");
  $("toastMsg").textContent = msg;
  $("toastUndo").hidden = !undo;
  ($("toastUndo") as HTMLButtonElement).onclick = () => { hideToast(); undo?.(); };
  t.hidden = false; t.classList.remove("out");
  clearTimeout(toastTimer); toastTimer = window.setTimeout(hideToast, 8000);
}
function hideToast() { const t = $("toast"); t.classList.add("out"); clearTimeout(toastTimer); toastTimer = window.setTimeout(() => { t.hidden = true; }, 180); }

/** back to the start screen (used when the open file is deleted) */
function closeDoc() {
  clearTimeout(saveTimer); handle = null; currentPath = null;
  load(""); setDirty(false);
  fileName = "untitled.md"; $("name").textContent = fileName;
  $("empty").hidden = false; document.body.classList.add("no-doc");
  markActive();
}
async function rescan() {
  if (root?.kind !== "tauri") return;
  files = await folderEntries(root.path);
  renderTree();
}

async function deleteEntry(rel: string, isDir: boolean) {
  if (!root) return;
  const name = rel.split("/").pop()!, parent = rel.split("/").slice(0, -1).join("/");
  const hit = (p: string) => p === rel || p.startsWith(rel + "/");
  const prev = currentPath, wasCurrent = prev !== null && hit(prev);
  try {
    let restore: () => Promise<void>;
    if (root.kind === "tauri") {
      const full = root.path.replace(/[\\/]+$/, "") + "/" + rel;
      await tauriInvoke("trash_path", { path: full });
      restore = async () => { await tauriInvoke("restore_path", { path: full }); if (isDir) emptyDirs.add(rel); await rescan(); };
    } else {
      const d = await dirHandle(parent, false);
      const target = isDir ? await d.getDirectoryHandle(name) : await d.getFileHandle(name);
      let sn: Snap;
      try { sn = await snapshot(target, { left: SNAP_LIMIT }); }
      catch (e) {
        if ((e as Error).message !== "too-big") throw e;
        if (!confirm(`“${name}” is too large to keep for undo. Delete it permanently?`)) return;
        sn = { name };
      }
      await d.removeEntry(name, { recursive: true });
      restore = async () => {
        if (!sn.data && !sn.kids) throw new Error("This item was too large to restore");
        const p = await dirHandle(parent, true);
        await restoreSnap(p, sn);
        if (isDir) { emptyDirs.add(rel); await walk(await p.getDirectoryHandle(name), rel + "/"); }
        else { const fh = await p.getFileHandle(name); files.set(rel, { getText: async () => (await fh.getFile()).text(), writer: fsWriter(fh) }); }
        renderTree();
      };
    }
    for (const k of [...files.keys()]) if (hit(k)) files.delete(k);
    for (const k of [...emptyDirs]) if (hit(k)) emptyDirs.delete(k);
    for (const arr of [history, fwd]) for (let i = arr.length - 1; i >= 0; i--) if (hit(arr[i])) arr.splice(i, 1);
    pending = null;
    if (parent) emptyDirs.add(parent); // the folder stays in the tree even if that was its last markdown file
    if (wasCurrent) closeDoc();
    renderTree();
    const undo = async () => {
      try { await restore(); toast(`Restored “${name}”`); if (wasCurrent && prev && files.has(prev)) await openPath(prev, "none"); }
      catch (e) { toast("Could not restore: " + String((e as Error).message ?? e)); }
    };
    undoStack.push({ run: undo });
    toast(`Deleted “${name}”`, () => { const i = undoStack.findIndex((u) => u.run === undo); if (i >= 0) undoStack.splice(i, 1); undo(); });
  } catch (e) { toast("Could not delete: " + String((e as Error).message ?? e)); }
}
function undoDelete() { const u = undoStack.pop(); if (u) { hideToast(); u.run(); } }

const collapsed = new Set<string>(JSON.parse(localStorage.getItem("mmdv-collapsed") || "[]"));
const saveCollapsed = () => localStorage.setItem("mmdv-collapsed", JSON.stringify([...collapsed]));

type Node = { dirs: Map<string, Node>; files: string[] };

/** the sidebar's top strip: folder name plus buttons for a new file / new folder */
function sideHeader(): HTMLElement {
  const h = document.createElement("div");
  h.className = "sidehead";
  const r = root!;
  const full = r.kind === "tauri" ? r.path.replace(/[\\/]+$/, "") : "";
  const label = r.kind === "tauri" ? baseName(full) : r.handle.name;
  const name = document.createElement("span");
  name.className = "name"; name.textContent = label; name.title = full || label;
  const acts = document.createElement("div");
  acts.className = "acts";
  const btn = (kind: "file" | "folder", action: ActionId, text: string, svg: string) => {
    const b = document.createElement("button");
    b.className = "icon"; b.setAttribute("aria-label", text);
    b.innerHTML = `<svg viewBox="0 0 16 16">${svg}</svg>`;
    b.onpointerenter = () => { const k = binding(action); b.title = k ? `${text} (${pretty(k)})` : text; };
    b.onclick = () => startNew(sel?.dir ?? "", kind); // the folder you last clicked, else the top level
    return b;
  };
  acts.append(
    btn("file", "newFile", "New file", '<path d="M4 2.5h4.5l3 3V8M4 2.5v11h4"/><path d="M8.5 2.5v3h3"/><path d="M11.5 10.5v4M9.5 12.5h4"/>'),
    btn("folder", "newFolder", "New folder", '<path d="M2 4.7A1.2 1.2 0 0 1 3.2 3.5h2.6l1.3 1.5h5.7A1.2 1.2 0 0 1 14 6.2V8M2 4.7v7.1A1.2 1.2 0 0 0 3.2 13H8"/><path d="M12 10v4M10 12h4"/>'),
  );
  h.append(name, acts);
  return h;
}

function renderTree() {
  const side = $("side");
  const show = files.size > 0 || emptyDirs.size > 0 || !!root;
  side.hidden = !show;
  $("grip").hidden = !show;
  $("toggleSide").hidden = !show;
  rendering = true;
  side.replaceChildren();
  if (root) side.append(sideHeader());
  const treeRoot: Node = { dirs: new Map(), files: [] };
  for (const path of [...files.keys()].sort()) {
    let n = treeRoot;
    const parts = path.split("/");
    for (const d of parts.slice(0, -1)) {
      if (!n.dirs.has(d)) n.dirs.set(d, { dirs: new Map(), files: [] });
      n = n.dirs.get(d)!;
    }
    n.files.push(path);
  }
  for (const d of emptyDirs) { // folders without markdown yet
    let n = treeRoot;
    for (const part of d.split("/")) { if (!n.dirs.has(part)) n.dirs.set(part, { dirs: new Map(), files: [] }); n = n.dirs.get(part)!; }
  }
  const draw = (n: Node, prefix: string, depth: number) => {
    const here = !!pending && pending.dir === prefix.replace(/\/$/, "");
    if (here && pending!.kind === "folder") drawNewRow(depth);
    for (const [name, child] of [...n.dirs].sort((x, y) => x[0].localeCompare(y[0]))) {
      const dirPath = prefix + name;
      const open = !collapsed.has(dirPath);
      if (renaming?.isDir && renaming.path === dirPath) { drawRenameRow(depth); if (open) draw(child, dirPath + "/", depth + 1); continue; }
      const b = document.createElement("button");
      b.className = "dir" + (open ? " open" : "");
      b.style.paddingLeft = 8 + depth * 12 + "px";
      b.title = dirPath;
      b.dataset.dir = dirPath;
      b.innerHTML = '<svg viewBox="0 0 16 16"><path d="M6 4l4 4-4 4"/></svg>';
      b.append(name);
      b.onclick = () => { open ? collapsed.add(dirPath) : collapsed.delete(dirPath); saveCollapsed(); renderTree(); };
      side.append(b);
      if (open) draw(child, dirPath + "/", depth + 1);
    }
    if (here && pending!.kind === "file") drawNewRow(depth);
    for (const path of n.files) {
      if (renaming && !renaming.isDir && renaming.path === path) { drawRenameRow(depth); continue; }
      const b = document.createElement("button");
      b.className = "file";
      b.dataset.path = path;
      b.style.paddingLeft = 8 + depth * 12 + 16 + "px";
      b.textContent = path.split("/").pop()!;
      b.title = path;
      b.onclick = () => openPath(path);
      side.append(b);
    }
  };
  type EditRow = { value: string; err: string; label: string; stem?: number; onInput: (v: string) => void; commit: (v: string) => void; cancel: () => void; live: () => boolean };
  const drawEditRow = (depth: number, isFile: boolean, o: EditRow) => {
    const row = document.createElement("div");
    row.className = "newrow";
    const pl = 8 + depth * 12;
    row.style.paddingLeft = pl + "px";
    row.style.setProperty("--il", pl + 21 + "px"); // where the input starts, so the message lines up under it
    const ic = document.createElement("span");
    ic.className = "newicon";
    ic.innerHTML = isFile
      ? '<svg viewBox="0 0 16 16"><path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/></svg>'
      : '<svg viewBox="0 0 16 16"><path d="M2 4.7A1.2 1.2 0 0 1 3.2 3.5h2.6l1.3 1.5h5.7A1.2 1.2 0 0 1 14 6.2v5.6a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8z"/></svg>';
    const input = document.createElement("input");
    input.className = "newinput" + (o.err ? " bad" : "");
    input.setAttribute("aria-label", o.label);
    input.value = o.value; input.spellcheck = false; input.autocomplete = "off";
    if (o.stem) input.dataset.stem = String(o.stem);
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); o.commit(input.value); }
      else if (e.key === "Escape") { e.preventDefault(); o.cancel(); }
    };
    input.oninput = () => { o.onInput(input.value); if (o.err) { o.err = ""; input.classList.remove("bad"); row.querySelector(".newerr")?.remove(); } };
    input.onblur = () => { if (!rendering && o.live()) setTimeout(() => { if (o.live() && document.activeElement !== input) o.cancel(); }, 120); };
    row.append(ic, input);
    if (o.err) { const er = document.createElement("div"); er.className = "newerr"; er.setAttribute("role", "alert"); er.textContent = o.err; row.append(er); }
    side.append(row);
  };
  const drawNewRow = (depth: number) => drawEditRow(depth, pending!.kind === "file", {
    value: pendingValue, err: pendingErr, label: pending!.kind === "file" ? "New file name" : "New folder name",
    onInput: (v) => { pendingValue = v; pendingErr = ""; }, commit: commitNew, cancel: cancelNew, live: () => !!pending,
  });
  const drawRenameRow = (depth: number) => {
    const n = renameValue, dot = n.lastIndexOf(".");
    drawEditRow(depth, !renaming!.isDir, {
      value: n, err: renameErr, label: "New name", stem: !renaming!.isDir && dot > 0 ? dot : 0,
      onInput: (v) => { renameValue = v; renameErr = ""; }, commit: commitRename, cancel: cancelRename, live: () => !!renaming,
    });
  };
  draw(treeRoot, "", 0);
  if (side.children.length <= (root ? 1 : 0)) { const h = document.createElement("div"); h.className = "side-empty"; h.textContent = "Empty folder. Use the buttons above or right-click to add a file or folder."; side.append(h); }
  markActive();
  rendering = false;
  const inp = side.querySelector<HTMLInputElement>(".newinput");
  if (inp) { inp.focus(); const stem = Number(inp.dataset.stem); if (stem) inp.setSelectionRange(0, stem); else inp.select(); inp.scrollIntoView({ block: "nearest" }); }
}

// make sure the folders above `path` are expanded (e.g. after following a link)
function reveal(path: string) {
  const parts = path.split("/").slice(0, -1);
  let changed = false;
  for (let i = 1; i <= parts.length; i++) changed = collapsed.delete(parts.slice(0, i).join("/")) || changed;
  if (changed) { saveCollapsed(); renderTree(); }
}

function markActive() {
  markSel();
  document.querySelectorAll<HTMLElement>("#side .file").forEach((b) => b.classList.toggle("active", b.dataset.path === currentPath));
  ($("back") as HTMLButtonElement).disabled = history.length === 0;
  ($("forward") as HTMLButtonElement).disabled = fwd.length === 0;
}

async function leaveOk(): Promise<boolean> {
  if (!dirty) return true;
  if (settings.autosave && canWrite) { await save(); return !dirty; }
  return confirm("You have unsaved changes. Discard them?");
}

async function openPath(path: string, how: "push" | "back" | "forward" | "none" = "push") {
  const e = files.get(path);
  if (!e || !(await leaveOk())) return;
  if (how === "push") { if (currentPath) history.push(currentPath); fwd.length = 0; }
  else if (how === "back") { history.pop(); if (currentPath) fwd.push(currentPath); }
  else if (how === "forward") { fwd.pop(); if (currentPath) history.push(currentPath); }
  currentPath = path;
  handle = e.writer ?? null;
  fileName = path.split("/").pop()!;
  $("name").textContent = path;
  reveal(path);
  load(await e.getText());
  markActive();
}

async function back() {
  const prev = history[history.length - 1];
  if (prev) await openPath(prev, "back");
}

async function forward() {
  const next = fwd[fwd.length - 1];
  if (next) await openPath(next, "forward");
}

$("preview").addEventListener("click", (ev) => {
  const a = (ev.target as HTMLElement).closest("a");
  if (!a) return;
  const href = a.getAttribute("href") || "";
  if (!href || href.startsWith("#")) return;
  ev.preventDefault();
  ev.stopPropagation();
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) { window.open(href, "_blank", "noopener"); return; }
  if (!currentPath) { alert("Open a folder first to follow relative links."); return; }
  const target = decodeURIComponent(new URL(href, "http://x/" + currentPath).pathname).replace(/^\//, "");
  if (files.has(target)) openPath(target);
  else alert("Not found in this folder: " + target);
}, true);

// --- modes ---
function setMode(m: Mode) {
  settings.mode = m; persist();
  $("main").dataset.mode = m;
  document.body.dataset.mode = m;
  if (m === "split") { driver = "preview"; setTimeout(() => syncFrom("preview"), 360); } // after the pane animation settles
  document.querySelectorAll<HTMLButtonElement>("#modes button").forEach((b) => b.classList.toggle("active", b.dataset.mode === m));
  placeThumb();
}
/** slide the highlight behind the active view button */
function placeThumbNow() { const seg = $("modes"); seg.classList.remove("ready"); placeThumb(); void seg.offsetWidth; seg.classList.add("ready"); }
function placeThumb() {
  const seg = $("modes"), b = seg.querySelector<HTMLElement>("button.active");
  if (!b) return;
  seg.style.setProperty("--x", b.offsetLeft + "px");
  seg.style.setProperty("--w", b.offsetWidth + "px");
}
window.addEventListener("resize", placeThumb);
new ResizeObserver(placeThumb).observe($("modes")); // also re-measure when it appears (start screen -> file) or its size changes
document.fonts?.ready.then(placeThumb);
requestAnimationFrame(() => requestAnimationFrame(() => $("modes").classList.add("ready")));

// --- synced scrolling (split view) ---
// Both panes are mapped block by block (heading, paragraph, list, code block...), so the source pane
// shows the markdown of whatever is at the top of the preview, and the other way round.
type Pane = "preview" | "source";
let driver: Pane = "preview"; // the pane the user is currently scrolling / typing in
const pvScroller = $("pane-preview");
const srcScroller = cm.scrollDOM;

/** top offset (in scroll coordinates) of every top-level block in the preview */
function previewStarts(): { starts: number[]; trailingEmpty: boolean } | null {
  try {
    const view = crepe.editor.action((ctx) => ctx.get(editorViewCtx));
    const base = pvScroller.getBoundingClientRect().top - pvScroller.scrollTop;
    const starts: number[] = [];
    let trailingEmpty = false;
    view.state.doc.forEach((node, offset, i, ) => {
      const el = view.nodeDOM(offset) as HTMLElement | null;
      if (!el || !el.getBoundingClientRect) return;
      starts.push(el.getBoundingClientRect().top - base);
      trailingEmpty = i === view.state.doc.childCount - 1 && node.type.name === "paragraph" && node.content.size === 0;
    });
    return { starts, trailingEmpty };
  } catch { return null; }
}

/** top offset (in scroll coordinates) of every top-level block in the source */
function sourceStarts(): number[] | null {
  const tree = ensureSyntaxTree(cm.state, cm.state.doc.length, 100);
  if (!tree) return null;
  const pad = cm.documentPadding.top;
  const starts: number[] = [];
  for (let n = tree.topNode.firstChild; n; n = n.nextSibling) starts.push(pad + cm.lineBlockAt(n.from).top);
  return starts;
}

/** piecewise-linear map of a scroll position from one pane's blocks onto the other's */
function mapScroll(v: number, from: number[], fromMax: number, to: number[], toMax: number): number {
  if (v <= from[0]) return Math.max(0, to[0] - (from[0] - v));
  let i = from.length - 1;
  while (i > 0 && from[i] > v) i--;
  const a = from[i], b = i + 1 < from.length ? from[i + 1] : Math.max(fromMax, a + 1);
  const c = to[i], d = i + 1 < to.length ? to[i + 1] : Math.max(toMax, c + 1);
  return c + Math.min(1, (v - a) / (b - a)) * (d - c);
}

function syncFrom(from: Pane) {
  if (!settings.syncScroll || settings.mode !== "split") return;
  const a = from === "preview" ? pvScroller : srcScroller;
  const b = from === "preview" ? srcScroller : pvScroller;
  const maxA = a.scrollHeight - a.clientHeight;
  const maxB = b.scrollHeight - b.clientHeight;
  if (b.clientHeight === 0 || a.clientHeight === 0) return;
  let target: number;
  if (maxA <= 0) target = 0;
  else if (a.scrollTop >= maxA - 1) target = maxB; // both end together
  else {
    const pv = previewStarts();
    const sv = sourceStarts();
    if (pv && sv && pv.trailingEmpty && pv.starts.length === sv.length + 1) pv.starts.pop();
    if (pv && sv && sv.length > 0 && pv.starts.length === sv.length) {
      target = from === "preview"
        ? mapScroll(a.scrollTop, pv.starts, maxA, sv, maxB)
        : mapScroll(a.scrollTop, sv, maxA, pv.starts, maxB);
    } else target = (a.scrollTop / maxA) * maxB; // block structure differs: fall back to proportional
  }
  target = Math.max(0, Math.min(maxB, target));
  if (Math.abs(b.scrollTop - target) > 1) b.scrollTop = target;
}

for (const [name, el] of [["preview", pvScroller], ["source", srcScroller]] as const) {
  for (const ev of ["pointerenter", "pointerdown", "wheel", "focusin", "touchstart"])
    el.addEventListener(ev, () => { driver = name; }, { passive: true });
  // only the pane the user is driving pushes its position to the other one (no feedback loop)
  el.addEventListener("scroll", () => { if (driver === name) syncFrom(name); }, { passive: true });
}
let resizeTimer: number | undefined;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = window.setTimeout(() => syncFrom(driver), 120); });

function applySync() {
  $("sync").classList.toggle("on", settings.syncScroll);
  $("sync").title = `Sync scrolling: ${settings.syncScroll ? "on" : "off"}${binding("sync") ? ` (${pretty(binding("sync"))})` : ""}`;
}
function toggleSync() {
  settings.syncScroll = !settings.syncScroll; persist(); applySync();
  if (settings.syncScroll) syncFrom(driver);
}

function cycleMode(step = 1) {
  const order: Mode[] = ["preview", "split", "source"];
  setMode(order[(order.indexOf(settings.mode) + step + 3) % 3]);
}
/** left/right: mirrors the layout and moves the toggle button to the same side as the sidebar */
function applySidePos() {
  const right = settings.sidePos === "right";
  $("main").classList.toggle("side-right", right);
  const t = $("toggleSide");
  t.classList.toggle("right", right);
  const bar = document.querySelector<HTMLElement>(right ? "#bar .group.right" : "#bar .group.left")!;
  if (right) bar.append(t); else bar.prepend(t);
  const sp = $("sidepos");
  sp.style.setProperty("--i", right ? "1" : "0");
  sp.querySelectorAll<HTMLButtonElement>("button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.pos === settings.sidePos)));
}
/** moves the sidebar to the other side: it slides shut at its edge, the layout flips while it is closed, then it slides open on the other edge */
let movingSide = false;
async function setSidePos(p: "left" | "right") {
  if (settings.sidePos === p || movingSide) return;
  const apply = () => { settings.sidePos = p; persist(); applySidePos(); };
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const main = $("main"), tog = $("toggleSide");
  if (still) { apply(); return; }
  movingSide = true;
  const wasOpen = settings.sideOpen && !$("side").hidden;
  const fade = (to: number) => tog.animate([{ opacity: 1 - to }, { opacity: to }], { duration: 150, fill: "forwards", easing: "cubic-bezier(.4, 0, .2, 1)" }).finished;
  main.classList.add("side-moving"); // quicker slide than the normal toggle
  if (wasOpen) main.classList.add("side-closed");
  await fade(0);
  if (wasOpen) await new Promise((r) => setTimeout(r, 120)); // let the slide-shut finish (0.27s in total)
  apply();
  void main.offsetWidth; // commit the flipped layout while the sidebar is still closed
  if (wasOpen) main.classList.remove("side-closed");
  await fade(1);
  tog.getAnimations().forEach((a) => a.cancel());
  setTimeout(() => main.classList.remove("side-moving"), 160); // after the slide-open has finished
  movingSide = false;
}
function applySide() {
  $("main").classList.toggle("side-closed", !settings.sideOpen);
  $("toggleSide").classList.toggle("open", settings.sideOpen);
  $("toggleSide").setAttribute("aria-pressed", String(settings.sideOpen));
  refreshHints();
}
// --- resizable panes (sidebar and split view) ---
/** makes `el` a drag handle: onDrag gets the pointer x, onReset runs on double-click */
function makeGrip(el: HTMLElement, onDrag: (x: number) => void, onReset: () => void) {
  el.addEventListener("pointerdown", (e) => {
    e.preventDefault(); el.setPointerCapture(e.pointerId);
    el.classList.add("dragging"); $("main").classList.add("resizing"); document.body.classList.add("resizing-side");
  });
  el.addEventListener("pointermove", (e) => { if (el.hasPointerCapture(e.pointerId)) onDrag(e.clientX); });
  const end = () => { el.classList.remove("dragging"); $("main").classList.remove("resizing"); document.body.classList.remove("resizing-side"); persist(); };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
  el.addEventListener("dblclick", () => { onReset(); persist(); });
}
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const SIDE_MIN = 160, SIDE_MAX = 520, SIDE_DEFAULT = 230;
const setSideWidth = (w: number) => $("main").style.setProperty("--side-w", Math.round(w) + "px");
function applySideWidth() { setSideWidth(clamp(settings.sideWidth || SIDE_DEFAULT, SIDE_MIN, SIDE_MAX)); }
makeGrip($("grip"),
  (x) => {
    const r = $("main").getBoundingClientRect();
    settings.sideWidth = clamp(settings.sidePos === "right" ? r.right - x : x - r.left, SIDE_MIN, SIDE_MAX); setSideWidth(settings.sideWidth);
  },
  () => { settings.sideWidth = SIDE_DEFAULT; applySideWidth(); });

const SPLIT_MIN = 0.3, SPLIT_MAX = 0.7;
const setSplit = (r: number) => $("main").style.setProperty("--split", r.toFixed(4));
function applySplit() { setSplit(clamp(settings.splitRatio || 0.5, SPLIT_MIN, SPLIT_MAX)); }
makeGrip($("grip2"),
  (x) => {
    const pv = $("pane-preview").getBoundingClientRect(), src = $("pane-source").getBoundingClientRect();
    settings.splitRatio = clamp((x - pv.left) / (src.right - pv.left), SPLIT_MIN, SPLIT_MAX); setSplit(settings.splitRatio);
    requestAnimationFrame(() => syncFrom(driver));
  },
  () => { settings.splitRatio = 0.5; applySplit(); setTimeout(() => syncFrom(driver), 340); });
function toggleSide() { settings.sideOpen = !settings.sideOpen; persist(); applySide(); }

// drag & drop a file onto the window
let dragDepth = 0;
const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
window.addEventListener("dragenter", (e) => { if (hasFiles(e)) { dragDepth++; document.body.classList.add("dragging"); } });
window.addEventListener("dragleave", (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("dragging"); } });
window.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener("drop", async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  const item = e.dataTransfer!.items[0];
  if (!item || !(await leaveOk())) return;
  try {
    const h = (await (item as any).getAsFileSystemHandle?.()) ?? null;
    const file: File | null = h?.kind === "file" ? await h.getFile() : item.getAsFile();
    if (!file) return;
    handle = h?.kind === "file" ? fsWriter(h) : null;
    currentPath = null;
    fileName = file.name;
    $("name").textContent = fileName;
    load(await file.text());
  } catch (err) { console.error(err); }
});

// --- wire up ---
$("open").onclick = open;
$("e-open").onclick = open;
$("e-folder").onclick = openFolder;
$("e-new").onclick = () => { hideEmpty(); document.querySelector<HTMLElement>("#preview .ProseMirror")?.focus(); };
$("toggleSide").onclick = toggleSide;
$("sync").onclick = toggleSync;
$("folder").onclick = openFolder;
$("back").onclick = back;
$("forward").onclick = forward;
$("save").onclick = save;
document.querySelectorAll<HTMLButtonElement>("#modes button").forEach((b) => (b.onclick = () => setMode(b.dataset.mode as Mode)));
const dlg = $<HTMLDialogElement>("dlg");
/** with autosave on there is nothing to save by hand, so the Save button steps aside (Ctrl+S still works) */
function applySaveVisibility() { $("save").hidden = settings.autosave && canWrite; }
const auto = $<HTMLInputElement>("autosave");
auto.checked = settings.autosave;
applySaveVisibility();
auto.onchange = () => { settings.autosave = auto.checked; persist(); applySaveVisibility(); if (auto.checked && dirty && canWrite) save(); };
$("settings").onclick = () => dlg.showModal();

// --- theme ---
const themeEl = $("theme"), themeIdx = { light: 0, dark: 1, system: 2 };
const lightQuery = matchMedia("(prefers-color-scheme: light)");
function applyTheme(animate = false) {
  const resolved = settings.theme === "system" ? (lightQuery.matches ? "light" : "dark") : settings.theme;
  const root = document.documentElement;
  if (animate) { root.classList.add("theming"); setTimeout(() => root.classList.remove("theming"), 380); }
  root.dataset.theme = resolved;
  themeEl.style.setProperty("--i", String(themeIdx[settings.theme as keyof typeof themeIdx]));
  themeEl.querySelectorAll<HTMLButtonElement>("button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.theme === settings.theme)));
}
themeEl.querySelectorAll<HTMLButtonElement>("button").forEach((b) => (b.onclick = () => {
  settings.theme = b.dataset.theme as typeof settings.theme; persist(); applyTheme(true); syncWindowTheme();
}));
lightQuery.addEventListener("change", () => { if (settings.theme === "system") applyTheme(true); });
async function syncWindowTheme() { // keeps the native title bar in step (desktop app only)
  if (!isTauri) return;
  try { const { getCurrentWindow } = await import("@tauri-apps/api/window"); await getCurrentWindow().setTheme(settings.theme === "system" ? null : settings.theme); } catch {}
}
applyTheme(); syncWindowTheme();
requestAnimationFrame(() => requestAnimationFrame(() => themeEl.classList.add("ready")));
$("close").onclick = () => dlg.close();
dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
// --- keyboard shortcuts (customizable) ---
const binding = (id: ActionId) => settings.keys[id] ?? ACTIONS.find((a) => a.id === id)!.def;
const pretty = (combo: string) => parts(combo).map(prettyKey).join("+");
// what was last clicked in the sidebar: new files/folders go there, and Delete acts on it (cleared by clicking anywhere else)
let sel: { dir: string; item?: { path: string; isDir: boolean } } | null = null;
function markSel() {
  document.querySelectorAll<HTMLElement>("#side .dir").forEach((b) => b.classList.toggle("sel", !!sel?.item?.isDir && sel.item.path === b.dataset.dir));
}
window.addEventListener("pointerdown", (e) => {
  const t = e.target as Element;
  if (t.closest("#ctx") || t.closest("#side .newrow") || t.closest("#side .sidehead")) return;
  const el = t.closest<HTMLElement>("#side .file, #side .dir");
  if (el?.classList.contains("dir")) sel = { dir: el.dataset.dir!, item: { path: el.dataset.dir!, isDir: true } };
  else if (el) { const p = el.dataset.path!; sel = { dir: p.split("/").slice(0, -1).join("/"), item: { path: p, isDir: false } }; }
  else if (t.closest("#side")) sel = { dir: "" };          // empty space in the sidebar = the top level
  else sel = null;
  markSel();
}, true);

/** the folder a new file/folder goes into: the focused sidebar item, else the open file's folder, else the top level */
function targetDir(t: Element): string {
  const item = t.closest?.<HTMLElement>("#side .file, #side .dir");
  if (item) return item.classList.contains("dir") ? item.dataset.dir! : item.dataset.path!.split("/").slice(0, -1).join("/");
  if (sel) return sel.dir;
  return currentPath ? currentPath.split("/").slice(0, -1).join("/") : "";
}
/** return false when the key wasn't used, so the browser keeps its normal behaviour (e.g. Delete while typing) */
const run: Record<ActionId, (t: Element) => boolean | void> = {
  open: () => void open(), save: () => void save(), cycle: () => cycleMode(1), cycleBack: () => cycleMode(-1),
  sync: () => toggleSync(), sidebar: () => toggleSide(), back: () => void back(), forward: () => void forward(),
  newFile: (t) => { if (root) startNew(targetDir(t), "file"); else $("e-new").click(); },
  newFolder: (t) => { if (!root) return false; startNew(targetDir(t), "folder"); },
  rename: (t) => {
    if (!root || t.closest("dialog") || t.matches("input, textarea")) return false;
    const item = t.closest<HTMLElement>("#side .file, #side .dir");
    if (item) { const dir = item.classList.contains("dir"); startRename((dir ? item.dataset.dir : item.dataset.path)!, dir); return; }
    if (sel?.item) { startRename(sel.item.path, sel.item.isDir); return; }
    if (currentPath && files.has(currentPath)) { startRename(currentPath, false); return; }
    return false;
  },
  delete: (t) => {
    if (!root || t.closest("dialog")) return false;
    if (t.matches("input, textarea")) return false;
    const item = t.closest<HTMLElement>("#side .file, #side .dir");
    if (item) { const dir = item.classList.contains("dir"); void deleteEntry((dir ? item.dataset.dir : item.dataset.path)!, dir); return; }
    if (sel?.item) { void deleteEntry(sel.item.path, sel.item.isDir); return; }
    // not on a sidebar item: only act with a modifier (a bare Delete belongs to the editor), and only on the open file
    if (/^(Ctrl|Alt)\+/.test(binding("delete")) && currentPath && files.has(currentPath)) { void deleteEntry(currentPath, false); return; }
    return false;
  },
};
const keysEl = $("keys"), keyNote = $("keynote"), keysReset = $("keysReset");
const noteDefault = keyNote.textContent!;
let recording: ActionId | null = null, noteTimer = 0;
function note(msg: string, bad = false) {
  keyNote.textContent = msg; keyNote.classList.toggle("bad", bad);
  clearTimeout(noteTimer); noteTimer = window.setTimeout(() => { keyNote.textContent = noteDefault; keyNote.classList.remove("bad"); }, 3500);
}
/** keep the tooltips in step with the current bindings */
function refreshHints() {
  const tip = (id: string, text: string, a: ActionId) => { const b = binding(a); $(id).title = b ? `${text} (${pretty(b)})` : text; };
  tip("toggleSide", settings.sideOpen ? "Hide sidebar" : "Show sidebar", "sidebar"); tip("open", "Open file", "open"); tip("save", "Save", "save");
  tip("back", "Back", "back"); tip("forward", "Forward", "forward");
  document.querySelector<HTMLElement>('#modes [data-mode="preview"]')!.title = binding("cycle") ? `Preview (${pretty(binding("cycle"))} to cycle)` : "Preview";
  applySync();
}
function renderKeys() {
  keysEl.textContent = "";
  for (const a of ACTIONS) {
    const b = binding(a.id), row = document.createElement("div");
    const dt = document.createElement("dt"); dt.textContent = a.label;
    const dd = document.createElement("dd");
    const btn = document.createElement("button");
    btn.className = "keybtn"; btn.title = "Click to change";
    if (recording === a.id) { btn.classList.add("recording"); btn.textContent = "Press keys…"; }
    else if (!b) { btn.classList.add("none"); btn.textContent = "Not set"; }
    else for (const k of parts(b)) { const kb = document.createElement("kbd"); kb.textContent = prettyKey(k); btn.append(kb); }
    btn.onclick = () => { recording = recording === a.id ? null : a.id; renderKeys(); btn.blur(); };
    dd.append(btn);
    if (settings.keys[a.id] !== undefined) {
      const r = document.createElement("button");
      r.className = "icon reset"; r.title = `Reset to ${pretty(a.def)}`; r.setAttribute("aria-label", "Reset shortcut");
      r.innerHTML = '<svg viewBox="0 0 16 16"><path d="M3 8a5 5 0 1 0 1.6-3.7M3 2.5v2.8h2.8"/></svg>';
      r.onclick = () => { delete settings.keys[a.id]; persist(); renderKeys(); refreshHints(); };
      dd.append(r);
    }
    row.append(dt, dd); keysEl.append(row);
  }
  keysReset.hidden = Object.keys(settings.keys).length === 0;
}
keysReset.onclick = () => { settings.keys = {}; persist(); recording = null; renderKeys(); refreshHints(); note("Shortcuts reset to defaults"); };
function assign(id: ActionId, combo: string) {
  const clash = ACTIONS.find((a) => a.id !== id && binding(a.id) === combo);
  if (clash) settings.keys[clash.id] = "";
  const def = ACTIONS.find((a) => a.id === id)!.def;
  if (combo === def) delete settings.keys[id]; else settings.keys[id] = combo;
  persist(); recording = null; renderKeys(); refreshHints();
  note(clash ? `${pretty(combo)} was used by “${clash.label}”, which is now unset` : `${ACTIONS.find((a) => a.id === id)!.label}: ${pretty(combo)}`);
}
dlg.addEventListener("cancel", (e) => { if (recording) { e.preventDefault(); recording = null; renderKeys(); } });
window.addEventListener("keydown", (e) => {
  if (recording) { // capture the next combo for the action being edited
    e.preventDefault(); e.stopPropagation();
    if (e.key === "Escape") { recording = null; renderKeys(); return; }
    if (e.key === "Backspace" || e.key === "Delete") { settings.keys[recording] = ""; persist(); recording = null; renderKeys(); refreshHints(); return; }
    const combo = comboFromEvent(e);
    if (!combo) return;
    const err = validate(combo);
    if (err) { note(err, true); return; }
    assign(recording, combo);
    return;
  }
  const combo = comboFromEvent(e);
  if (!combo) return;
  const tgt = e.target as Element;
  if (combo === "Ctrl+Z" && undoStack.length && !tgt.closest?.("#preview .ProseMirror, #source .cm-content, input, textarea, dialog")) { e.preventDefault(); undoDelete(); return; }
  const hit = ACTIONS.find((a) => binding(a.id) === combo);
  if (hit) { if (run[hit.id](tgt) !== false) e.preventDefault(); return; }
  // the desktop app is not a web page: a reload would close the open file or folder, so swallow the reload keys
  if (isTauri && ["Ctrl+R", "Ctrl+Shift+R", "F5", "Ctrl+F5", "Ctrl+Shift+F5"].includes(combo)) e.preventDefault();
}, true);
renderKeys(); refreshHints();

// --- custom right-click menu ---
const hintFor = (a: ActionId) => (binding(a) ? pretty(binding(a)) : undefined);
async function pasteInto(target: HTMLElement) {
  try {
    const text = await navigator.clipboard.readText();
    if (!text) return;
    target.focus();
    const dt = new DataTransfer(); dt.setData("text/plain", text);
    const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
    if (target.dispatchEvent(ev)) document.execCommand("insertText", false, text); // editor ignored it: insert plain text
  } catch { /* clipboard permission denied */ }
}
window.addEventListener("contextmenu", (e) => {
  const t = e.target as Element;
  if (e.shiftKey) return; // Shift + right-click keeps the browser's own menu (handy for Inspect)
  e.preventDefault();
  if (t.closest("dialog")) return;
  const editable = t.closest<HTMLElement>("#preview .ProseMirror, #source .cm-content");
  const link = t.closest<HTMLAnchorElement>("#preview a");
  const file = t.closest<HTMLElement>("#side .file");
  const hasSel = !!window.getSelection()?.toString();
  const noDoc = document.body.classList.contains("no-doc");
  const items: MenuItem[] = [];
  const group = (...g: MenuItem[]) => { if (g.length) { if (items.length) items.push("sep"); items.push(...g); } };

  if (editable) {
    group(
      { icon: "cut", label: "Cut", hint: "Ctrl+X", disabled: !hasSel, run: () => document.execCommand("cut") },
      { icon: "copy", label: "Copy", hint: "Ctrl+C", disabled: !hasSel, run: () => document.execCommand("copy") },
      { icon: "paste", label: "Paste", hint: "Ctrl+V", run: () => pasteInto(editable) },
      { icon: "selectall", label: "Select all", hint: "Ctrl+A", run: () => { editable.focus(); document.execCommand("selectAll"); } },
    );
  } else if (hasSel) group({ icon: "copy", label: "Copy", hint: "Ctrl+C", run: () => document.execCommand("copy") });
  if (link?.getAttribute("href")) group({ icon: "link", label: "Copy link address", run: () => navigator.clipboard.writeText(link.getAttribute("href")!) });
  const dirEl = t.closest<HTMLElement>("#side .dir");
  if (dirEl && root) { // a folder in the sidebar: create something inside it
    const dir = dirEl.dataset.dir!;
    showMenu(e.clientX, e.clientY, [
      { title: dir.split("/").pop()!, icon: "folder" },
      "sep",
      { heading: "Create" },
      { icon: "newfile", label: "New file", hint: hintFor("newFile"), run: () => startNew(dir, "file") },
      { icon: "newfolder", label: "New folder", hint: hintFor("newFolder"), run: () => startNew(dir, "folder") },
      "sep",
      { heading: "Manage" },
      { icon: "rename", label: "Rename", hint: hintFor("rename"), run: () => startRename(dir, true) },
      { icon: "trash", label: "Delete", hint: hintFor("delete"), run: () => deleteEntry(dir, true) },
    ]);
    return;
  }
  if (file) { // a file in the sidebar gets its own small menu: only things that make sense for that file
    const path = file.dataset.path;
    showMenu(e.clientX, e.clientY, [
      { title: path?.split("/").pop() ?? "", icon: "file" },
      "sep",
      { icon: "file", label: "Open", run: () => file.click() },
      "sep",
      { heading: "Copy" },
      { icon: "copy", label: "Copy file name", run: () => navigator.clipboard.writeText(file.textContent || "") },
      ...(path ? [{ icon: "copy", label: "Copy path", run: () => navigator.clipboard.writeText(path) }] : []),
      ...(path && root ? ["sep" as const, { heading: "Manage" }, { icon: "rename", label: "Rename", hint: hintFor("rename"), run: () => startRename(path, false) }, { icon: "trash", label: "Delete", hint: hintFor("delete"), run: () => deleteEntry(path, false) }] : []),
    ]);
    return;
  }
  if (t.closest("#side") && root) group(
    { heading: "Create" },
    { icon: "newfile", label: "New file", hint: hintFor("newFile"), run: () => startNew("", "file") },
    { icon: "newfolder", label: "New folder", hint: hintFor("newFolder"), run: () => startNew("", "folder") },
  );
  if (!noDoc) {
    group(
      { heading: "View" },
      ...(["preview", "split", "source"] as Mode[]).map((m) => ({ icon: m, label: m[0].toUpperCase() + m.slice(1), checked: settings.mode === m, run: () => setMode(m) })),
      ...(settings.mode === "split" ? [{ icon: "sync", label: "Sync scrolling", hint: hintFor("sync"), checked: settings.syncScroll, run: () => toggleSync() }] : []),
      ...(files.size > 0 ? [
        { icon: "sidebar", label: settings.sideOpen ? "Hide sidebar" : "Show sidebar", hint: hintFor("sidebar"), run: () => toggleSide() },
        { icon: "sidebar", label: settings.sidePos === "right" ? "Move sidebar to the left" : "Move sidebar to the right", run: () => setSidePos(settings.sidePos === "right" ? "left" : "right") },
      ] : []),
    );
  }
  group(
    { heading: "File" },
    ...(!noDoc ? [{ icon: "save", label: "Save", hint: hintFor("save"), run: () => save() }] : []),
    { icon: "file", label: "Open file…", hint: hintFor("open"), run: () => open() },
    { icon: "folder", label: "Open folder…", run: () => openFolder() },
  );
  group({ heading: "App" }, { icon: "settings", label: "Settings", run: () => dlg.showModal() });
  showMenu(e.clientX, e.clientY, items);
});
if (!isTauri) window.addEventListener("beforeunload", (e) => { if (dirty) e.preventDefault(); });

if (!canWrite) {
  auto.disabled = true; auto.checked = false;
  auto.closest("label")?.classList.add("unavailable");
  $("autohint").textContent =
    "Not available in this browser: it can't write back to your files. Use the MMDV desktop app, or Chrome / Edge.";
}
async function initTauri() {
  const { getCurrentWebview } = await import("@tauri-apps/api/webview");
  await getCurrentWebview().onDragDropEvent(async (ev) => {
    const t = ev.payload.type;
    if (t === "enter" || t === "over") document.body.classList.add("dragging");
    else if (t === "leave") document.body.classList.remove("dragging");
    else if (t === "drop") {
      document.body.classList.remove("dragging");
      const p = ev.payload.paths[0];
      if (!p) return;
      try {
        if (await tauriInvoke<boolean>("is_dir", { path: p })) { files = await folderEntries(p); await showFolder(); }
        else await openFilePath(p);
      } catch (err) { console.error(err); alert("Could not open: " + err); }
    }
  });
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().onCloseRequested(async (ev) => {
    if (!dirty) return;
    if (settings.autosave) { await save(); if (!dirty) return; }
    const { ask } = await import("@tauri-apps/plugin-dialog");
    if (!(await ask("You have unsaved changes. Close anyway?", { title: "MMDV", kind: "warning" }))) ev.preventDefault();
  });
  const launch = await tauriInvoke<string | null>("launch_path");
  if (launch) await openFilePath(launch);
}
if (isTauri) initTauri().catch(console.error);

applySideWidth(); applySplit(); applySidePos(); applySide();
$("sidepos").querySelectorAll<HTMLButtonElement>("button").forEach((b) => (b.onclick = () => setSidePos(b.dataset.pos as "left" | "right")));
requestAnimationFrame(() => requestAnimationFrame(() => $("sidepos").classList.add("ready")));
applySync();
setMode(settings.mode);
// a block picked with the drag handle stays selected; let Escape or a click on empty space around the page drop it
function clearBlockSelection(): boolean {
  const view = crepe.editor.action((ctx) => ctx.get(editorViewCtx));
  const sel = view.state.selection;
  if (!("node" in sel)) return false; // not a node selection
  view.dispatch(view.state.tr.setSelection(TextSelection.near(sel.$to, 1)));
  view.focus();
  return true;
}
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !document.querySelector("dialog[open], #ctx") && clearBlockSelection()) e.preventDefault();
}, true);
document.getElementById("pane-preview")!.addEventListener("pointerdown", (e) => {
  const t = e.target as Element;
  if (t.closest(".milkdown-block-handle, .ProseMirror > *")) return; // handled by the editor itself
  clearBlockSelection();
});

// The block handle follows the pointer's height only. When the pointer wanders into the empty margin beside the text (or out of the
// page) away from the handle itself, hide it again instead of leaving it attached to the last block you touched.
{
  const pane = document.getElementById("pane-preview")!;
  const handle = () => pane.querySelector<HTMLElement>(".milkdown-block-handle");
  const hideHandle = () => { const h = handle(); if (h && h.dataset.show === "true") h.dataset.show = "false"; };
  pane.addEventListener("pointermove", (e) => {
    const t = e.target as Element;
    if (t.closest(".ProseMirror, .milkdown-block-handle")) return;
    const h = handle();
    if (!h || h.dataset.show !== "true") return;
    const r = h.getBoundingClientRect();
    // keep it while travelling sideways along the same line towards the handle
    if (e.clientY < r.top - 6 || e.clientY > r.bottom + 6) hideHandle();
  });
  pane.addEventListener("pointerleave", (e) => {
    const to = e.relatedTarget as Element | null;
    if (!to?.closest?.(".milkdown-block-handle")) hideHandle();
  });
}

crepe.create();
