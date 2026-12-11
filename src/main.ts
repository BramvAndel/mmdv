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

let syncing = false;
let quietUntil = 0; // ignore the preview's delayed echo after we set its content ourselves
const quiet = () => (quietUntil = Date.now() + 600);

const settings = { autosave: false, sideOpen: true, sidePos: "left" as "left" | "right", sideWidth: 230, splitRatio: 0.5, syncScroll: true, keys: {} as Partial<Record<ActionId, string>>, theme: "dark" as "light" | "dark" | "system", restore: true, mode: "preview" as Mode, ...JSON.parse(localStorage.getItem("mmdv") || "{}") };
const persist = () => localStorage.setItem("mmdv", JSON.stringify(settings));

// --- editors ---
const crepe = new Crepe({
  root: $("preview"),
  defaultValue: "",
  features: { [Crepe.Feature.Latex]: false, [Crepe.Feature.ImageBlock]: false },
});
crepe.on((l) => l.markdownUpdated((_, md) => { if (doc && !syncing && Date.now() > quietUntil && md !== doc.text) changed(md, "preview"); }));

const cmExt = [basicSetup, syntaxHighlighting(grayHighlight), markdown(), EditorView.lineWrapping,
  EditorView.updateListener.of((u) => { if (doc && u.docChanged && !syncing) changed(u.state.doc.toString(), "source"); })];
const cm = new EditorView({ parent: $("source"), state: EditorState.create({ doc: "", extensions: cmExt }) });

function changed(md: string, from: "preview" | "source") {
  const d = doc!;
  d.text = md;
  if (d.preview) pin(d);
  syncing = true;
  if (from === "preview") cm.dispatch({ changes: { from: 0, to: cm.state.doc.length, insert: md } });
  else { quiet(); crepe.editor.action(replaceAll(md)); }
  syncing = false;
  requestAnimationFrame(() => syncFrom(from));
  refreshDirty();
  clearTimeout(d.timer); // typed back to the saved text: nothing to write
  if (isDirty(d) && settings.autosave && canWrite && d.writer) d.timer = window.setTimeout(() => void save(d), 1000);
}

function hideEmpty() { $("empty").hidden = true; document.body.classList.remove("no-doc"); placeThumbNow(); }

// --- documents: every open file is a tab ---
type Writer = { write: (t: string) => Promise<void> };
type Doc = {
  id: string; name: string; text: string;
  savedText: string; // what is on disk (or was loaded); "unsaved" simply means the text differs, so undoing back to it clears the dot
  writer: Writer | null;
  wsId: string | null; rel: string | null; // set when the file belongs to a folder in the sidebar
  path: string | null;                      // desktop: absolute path of a standalone file
  fsHandle: any;                            // browser: handle of a standalone file
  preview?: boolean; // opened with a single click: the next single click replaces this tab until it is edited or pinned
  cmState?: EditorState; pv: number; src: number; timer?: number;
};
const docs: Doc[] = [];
let doc: Doc | null = null; // the one on screen
let docSeq = 0;
const history: string[] = []; // ids of the documents viewed before this one
const fwd: string[] = [];
const isDirty = (d: Doc) => d.text !== d.savedText;
const docById = (id: string | undefined | null) => docs.find((d) => d.id === id);

const hasFS = "showOpenFilePicker" in window;
const isTauri = "__TAURI_INTERNALS__" in window;
const canWrite = isTauri || hasFS; // can we write back to the original file?
const fsWriter = (h: any): Writer => ({
  write: async (t) => { const w = await h.createWritable(); await w.write(t); await w.close(); },
});
const tauriInvoke = async <T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> =>
  (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);
const pathWriter = (path: string): Writer => ({ write: (t) => tauriInvoke("write_text", { path, text: t }) });
const baseName = (p: string) => p.split(/[\\/]/).pop()!;
const MD_FILTER = [{ name: "Markdown", extensions: ["md", "markdown", "txt"] }];

function makeDoc(init: Partial<Doc> & { name: string; text: string }): Doc {
  return { id: "d" + ++docSeq, savedText: init.text, writer: null, wsId: null, rel: null, path: null, fsHandle: null, pv: 0, src: 0, ...init };
}
/** new tabs open right next to the one you are on */
function addDoc(d: Doc) { docs.splice(doc ? docs.indexOf(doc) + 1 : docs.length, 0, d); return d; }

/** put a document's content into both editors */
function paintDoc(d: Doc) {
  hideEmpty();
  syncing = true;
  cm.setState(d.cmState && d.cmState.doc.toString() === d.text ? d.cmState : EditorState.create({ doc: d.text, extensions: cmExt }));
  quiet();
  crepe.editor.action(replaceAll(d.text));
  syncing = false;
  const restore = () => { pvScroller.scrollTop = d.pv; srcScroller.scrollTop = d.src; };
  restore(); requestAnimationFrame(() => { restore(); requestAnimationFrame(restore); });
}
/** remember what is needed to come back to this document exactly as it was */
function stash(d: Doc) { d.cmState = cm.state; d.pv = pvScroller.scrollTop; d.src = srcScroller.scrollTop; }

function activate(d: Doc, how: "push" | "back" | "forward" | "none" = "push") {
  if (doc === d) { refreshAll(); return; }
  if (doc) {
    stash(doc);
    if (how === "push") { history.push(doc.id); fwd.length = 0; }
    else if (how === "back") { history.pop(); fwd.push(doc.id); }
    else if (how === "forward") { fwd.pop(); history.push(doc.id); }
  }
  doc = d;
  const w = wsById(d.wsId);
  if (w) { useWs(w); reveal(d.rel!); }
  paintDoc(d);
  refreshAll();
}

function showEmpty() {
  syncing = true;
  cm.setState(EditorState.create({ doc: "", extensions: cmExt }));
  quiet(); crepe.editor.action(replaceAll(""));
  syncing = false;
  $("empty").hidden = false; document.body.classList.add("no-doc");
}

/** drops a document without asking (used after the user has decided, or when its file is gone) */
function removeDoc(d: Doc) {
  clearTimeout(d.timer);
  const i = docs.indexOf(d);
  if (i < 0) return;
  docs.splice(i, 1);
  for (const arr of [history, fwd]) for (let k = arr.length - 1; k >= 0; k--) if (arr[k] === d.id) arr.splice(k, 1);
  if (doc === d) {
    doc = null; // so activating the next one doesn't stash or log the closed document
    const next = docById(history.pop()) ?? docs[i] ?? docs[i - 1] ?? null;
    if (next) activate(next, "none"); else { showEmpty(); refreshAll(); }
  } else refreshAll();
}
/** closes several documents together, asking once about unsaved changes. false = the user cancelled */
async function closeMany(list: Doc[]): Promise<boolean> {
  if (settings.autosave && canWrite) for (const d of list) if (isDirty(d) && d.writer) await save(d);
  const left = list.filter(isDirty);
  if (left.length) {
    const a = await askSave(left.map((d) => d.name));
    if (a === "cancel") return false;
    if (a === "save") for (const d of left) if (!(await save(d))) return false;
  }
  for (const d of list) removeDoc(d);
  return true;
}
const closeTab = (d: Doc) => closeMany([d]);

/** a preview tab becomes a normal one */
function pin(d: Doc) { if (d.preview) { d.preview = false; renderTabs(); } }

function newUntitled() {
  let n = 1, name = "untitled.md";
  while (docs.some((d) => d.name === name && !d.path && !d.wsId)) name = `untitled-${++n}.md`;
  activate(addDoc(makeDoc({ name, text: "" })));
  requestAnimationFrame(() => { if (settings.mode === "source") cm.focus(); else document.querySelector<HTMLElement>("#preview .ProseMirror")?.focus(); });
}

async function docForFile(path: string): Promise<Doc> {
  const key = path.replace(/\\/g, "/").toLowerCase();
  const have = docs.find((d) => d.path && d.path.replace(/\\/g, "/").toLowerCase() === key);
  if (have) return have;
  const text = await tauriInvoke<string>("read_text", { path });
  return addDoc(makeDoc({ name: baseName(path), text, writer: pathWriter(path), path }));
}
async function openFilePath(path: string) { const d = await docForFile(path); activate(d); return d; }
async function openHandle(h: any) {
  for (const d of docs) if (d.fsHandle && (await d.fsHandle.isSameEntry?.(h))) { activate(d); return d; }
  const file: File = await h.getFile();
  const d = addDoc(makeDoc({ name: file.name, text: await file.text(), writer: fsWriter(h), fsHandle: h }));
  activate(d); return d;
}
async function openFileObject(file: File) { // no write access without the File System Access API
  const d = addDoc(makeDoc({ name: file.name, text: await file.text() }));
  activate(d); return d;
}

function pickViaInput(): Promise<File[]> {
  return new Promise((res) => {
    const i = document.createElement("input");
    i.type = "file"; i.multiple = true;
    i.accept = ".md,.markdown,.txt,text/markdown,text/plain";
    i.onchange = () => res(Array.from(i.files ?? []));
    i.oncancel = () => res([]);
    i.click();
  });
}

async function open() {
  sel = null; markSel();
  try {
    if (isTauri) {
      const { open: pick } = await import("@tauri-apps/plugin-dialog");
      const p = await pick({ multiple: true, filters: MD_FILTER });
      for (const f of Array.isArray(p) ? p : typeof p === "string" ? [p] : []) await openFilePath(f);
    } else if (hasFS) {
      const hs = await (window as any).showOpenFilePicker({
        multiple: true, types: [{ description: "Markdown", accept: { "text/markdown": [".md", ".markdown", ".txt"] } }],
      });
      for (const h of hs) await openHandle(h);
    } else for (const f of await pickViaInput()) await openFileObject(f);
  } catch (e) {
    if ((e as DOMException).name !== "AbortError") { console.error(e); alert("Could not open file: " + e); }
  }
}

function download(d: Doc) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([d.text], { type: "text/markdown" }));
  a.download = d.name;
  a.click();
  URL.revokeObjectURL(a.href);
  d.savedText = d.text; refreshDirty();
}

async function save(d: Doc | null = doc): Promise<boolean> {
  if (!d) return false;
  clearTimeout(d.timer);
  if (!canWrite) { download(d); return true; }
  try {
    if (!d.writer) {
      if (isTauri) {
        const { save: pickSave } = await import("@tauri-apps/plugin-dialog");
        const p = await pickSave({ defaultPath: d.name, filters: MD_FILTER });
        if (!p) return false;
        d.writer = pathWriter(p); d.name = baseName(p); d.path = p;
      } else {
        const h = await (window as any).showSaveFilePicker({ suggestedName: d.name,
          types: [{ description: "Markdown", accept: { "text/markdown": [".md"] } }] });
        d.writer = fsWriter(h); d.name = h.name; d.fsHandle = h;
      }
      refreshAll();
    }
    const snap = d.text;
    await d.writer.write(snap);
    d.savedText = snap;
    pin(d);
    refreshDirty();
    return true;
  } catch (e) {
    if ((e as DOMException).name !== "AbortError") { console.error(e); alert("Could not save file: " + e); }
    return false;
  }
}

// --- folders: the sidebar can hold several ---
type Entry = { getText: () => Promise<string>; writer?: Writer };
type Root = { kind: "tauri"; path: string } | { kind: "fs"; handle: any } | null; // where new files/folders get written (null = read-only)
type Ws = {
  id: string; key: string; name: string; root: Root; hidden: boolean;
  files: Map<string, Entry>;
  emptyDirs: Set<string>; // folders created here that have no markdown yet, so the tree can still show them
  collapsed: Set<string>;
};
const wss: Ws[] = [];
let wsSeq = 0;
// The folder the sidebar actions currently work on. `files`, `root`, `emptyDirs` and `collapsed` always point at its data.
let ws: Ws | null = null;
let files = new Map<string, Entry>();
let root: Root = null;
let emptyDirs = new Set<string>();
let collapsed = new Set<string>();
function useWs(w: Ws | null) { ws = w; files = w?.files ?? new Map(); root = w?.root ?? null; emptyDirs = w?.emptyDirs ?? new Set(); collapsed = w?.collapsed ?? new Set(); }
const wsById = (id: string | null | undefined) => wss.find((w) => w.id === id) ?? null;
const trimSlash = (p: string) => p.replace(/[\\/]+$/, "");

const COLLAPSED_KEY = "mmdv-collapsed2";
function loadCollapsed(key: string): Set<string> {
  try { return new Set<string>(JSON.parse(localStorage.getItem(COLLAPSED_KEY) || "{}")[key] ?? []); } catch { return new Set(); }
}
function saveCollapsed() {
  if (!ws) return;
  try { const all = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || "{}"); all[ws.key] = [...collapsed]; localStorage.setItem(COLLAPSED_KEY, JSON.stringify(all)); } catch { /* storage full or blocked */ }
}
const SHUT_KEY = "mmdv-shut";
const readShut = (): Record<string, boolean> => { try { return JSON.parse(localStorage.getItem(SHUT_KEY) || "{}"); } catch { return {}; } };
/** fold or unfold a whole folder section and remember it for next time */
function setShut(w: Ws, shut: boolean) {
  w.hidden = shut;
  try { const all = readShut(); if (shut) all[w.key] = true; else delete all[w.key]; localStorage.setItem(SHUT_KEY, JSON.stringify(all)); } catch { /* storage unavailable */ }
}
const newWs = (key: string, name: string, r: Root): Ws =>
  ({ id: "w" + ++wsSeq, key, name, root: r, hidden: !!readShut()[key], files: new Map(), emptyDirs: new Set(), collapsed: loadCollapsed(key) });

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
  const rels = await tauriInvoke<string[]>("list_md", { dir });
  const m = new Map<string, Entry>();
  for (const r of rels) {
    const full = trimSlash(dir) + "/" + r;
    m.set(r, { getText: () => tauriInvoke<string>("read_text", { path: full }), writer: pathWriter(full) });
  }
  return m;
}
/** refresh a folder's file list in place (the aliases keep pointing at the same Map) */
function replaceFiles(next: Map<string, Entry>) { files.clear(); for (const [k, v] of next) files.set(k, v); }

async function addTauriFolder(dir: string): Promise<Ws> {
  const key = trimSlash(dir);
  const dup = wss.find((w) => w.root?.kind === "tauri" && trimSlash(w.root.path).toLowerCase() === key.toLowerCase());
  if (dup) return dup;
  const w = newWs(key, baseName(key) || key, { kind: "tauri", path: dir });
  w.files = await folderEntries(dir);
  wss.push(w);
  return w;
}
async function addFsFolder(handle: any): Promise<Ws> {
  for (const o of wss) if (o.root?.kind === "fs" && (await o.root.handle.isSameEntry?.(handle))) return o;
  const w = newWs("fs:" + handle.name, handle.name, { kind: "fs", handle });
  wss.push(w);
  useWs(w);
  await walk(handle, "");
  return w;
}
function addListFolder(list: FileList): Ws { // read-only fallback: nothing to create files in
  const arr = Array.from(list);
  const name = arr[0]?.webkitRelativePath.split("/")[0] || "Folder";
  const w = newWs("list:" + name + ":" + ++wsSeq, name, null);
  for (const f of arr) {
    const path = f.webkitRelativePath.split("/").slice(1).join("/");
    if (MD.test(path) && !path.split("/").some((p) => p.startsWith(".") || p === "node_modules")) w.files.set(path, { getText: () => f.text() });
  }
  wss.push(w);
  return w;
}

/** the folder is in the list: show it, and open its README when nothing else is open */
async function folderAdded(w: Ws, replace = false) {
  if (replace) for (const o of [...wss]) if (o !== w && !(await closeFolder(o))) break;
  useWs(w); setShut(w, false);
  if (!settings.sideOpen) { settings.sideOpen = true; persist(); applySide(); }
  renderTree();
  if (!docs.length) {
    const sorted = [...w.files.keys()].sort();
    const first = sorted.find((p) => /(^|\/)readme\.md$/i.test(p)) ?? sorted[0];
    if (first) await openRel(w, first);
  }
  saveSessionSoon();
}

async function openFolder(replace = false) {
  try {
    let w: Ws;
    if (isTauri) {
      const { open: pick } = await import("@tauri-apps/plugin-dialog");
      const dir = await pick({ directory: true, multiple: false });
      if (typeof dir !== "string") return;
      w = await addTauriFolder(dir);
    } else if (hasFS) {
      w = await addFsFolder(await (window as any).showDirectoryPicker({ mode: "readwrite" }));
    } else {
      const list = await pickFolderViaInput();
      if (!list) return;
      w = addListFolder(list);
    }
    await folderAdded(w, replace);
  } catch (e) {
    if ((e as DOMException).name !== "AbortError") { console.error(e); alert("Could not open folder: " + e); }
  }
}

/** takes a folder out of the sidebar (its open tabs close with it); nothing is deleted from disk */
async function closeFolder(w: Ws): Promise<boolean> {
  if (!(await closeMany(docs.filter((d) => d.wsId === w.id)))) return false;
  wss.splice(wss.indexOf(w), 1);
  if (ws === w) useWs(wss[0] ?? null);
  if (sel?.ws === w.id) sel = null;
  renderTree(); saveSessionSoon();
  return true;
}

async function docForRel(w: Ws, rel: string): Promise<Doc | null> {
  const have = docs.find((d) => d.wsId === w.id && d.rel === rel);
  if (have) return have;
  const e = w.files.get(rel);
  if (!e) return null;
  return addDoc(makeDoc({ name: baseName(rel), text: await e.getText(), writer: e.writer ?? null, wsId: w.id, rel }));
}
async function openRel(w: Ws, rel: string, how: "push" | "back" | "forward" | "none" = "push", preview = false) {
  const had = docs.some((x) => x.wsId === w.id && x.rel === rel);
  const old = docs.find((x) => x.preview);
  const d = await docForRel(w, rel);
  if (!d) return;
  if (!had && preview) d.preview = true;
  activate(d, how);
  if (!had && preview && old && old !== d) removeDoc(old); // like VS Code: a single click reuses the preview tab
}

// --- creating files & folders (sidebar) ---
let pending: { ws: string; dir: string; kind: "file" | "folder" } | null = null; // the inline "name it" row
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
  renaming = null; pending = { ws: ws!.id, dir, kind }; pendingValue = ""; pendingErr = "";
  renderTree();
}
function cancelNew() { if (!pending) return; pending = null; pendingErr = ""; renderTree(); }
async function commitNew(raw: string) {
  if (!pending || !root) return;
  const { dir, kind } = pending, w = ws!;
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
      let entry: Entry;
      if (root.kind === "tauri") {
        const full = trimSlash(root.path) + "/" + rel;
        await tauriInvoke("create_file", { path: full });
        entry = { getText: () => tauriInvoke<string>("read_text", { path: full }), writer: pathWriter(full) };
      } else {
        const d = await dirHandle(dir, true);
        try { await d.getFileHandle(name); return fail(`“${name}” already exists`); } catch (e) { if ((e as DOMException).name !== "NotFoundError") throw e; }
        const h = await d.getFileHandle(name, { create: true });
        entry = { getText: async () => (await h.getFile()).text(), writer: fsWriter(h) };
      }
      useWs(w); files.set(rel, entry);
      pending = null; pendingErr = "";
      renderTree();
      await openRel(w, rel);
    } else {
      if ([...files.keys()].some((k) => k.toLowerCase().startsWith(low + "/")) || [...emptyDirs].some((k) => k.toLowerCase() === low))
        return fail(`“${name}” already exists`);
      if (root.kind === "tauri") await tauriInvoke("create_dir", { path: trimSlash(root.path) + "/" + rel });
      else {
        const d = await dirHandle(dir, true);
        try { await d.getDirectoryHandle(name); return fail(`“${name}” already exists`); } catch (e) { if ((e as DOMException).name !== "NotFoundError") throw e; }
        await d.getDirectoryHandle(name, { create: true });
      }
      useWs(w); emptyDirs.add(rel); collapsed.delete(rel); saveCollapsed();
      pending = null; pendingErr = "";
      renderTree();
    }
  } catch (e) { fail(String((e as Error).message ?? e)); }
}


// --- renaming files & folders ---
let renaming: { ws: string; path: string; isDir: boolean } | null = null; // the sidebar row that is currently an input
let renameValue = "", renameErr = "";
function startRename(path: string, isDir: boolean) {
  if (!root) return;
  if (!settings.sideOpen) { settings.sideOpen = true; persist(); applySide(); }
  const parts = path.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) collapsed.delete(parts.slice(0, i).join("/"));
  saveCollapsed();
  pending = null; renaming = { ws: ws!.id, path, isDir }; renameValue = path.split("/").pop()!; renameErr = "";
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
async function moveEntry(rel: string, newRel: string, isDir: boolean, w: Ws = ws!) {
  useWs(w);
  if (!root) return;
  const oldName = rel.split("/").pop()!, name = newRel.split("/").pop()!, parent = rel.split("/").slice(0, -1).join("/");
  if (root.kind === "tauri") {
    const base = trimSlash(root.path) + "/";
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
  useWs(w);
  const dirs = [...emptyDirs].map(mv); emptyDirs.clear(); dirs.forEach((x) => emptyDirs.add(x));
  const col = [...collapsed].map(mv); collapsed.clear(); col.forEach((x) => collapsed.add(x)); saveCollapsed();
  if (sel?.ws === w.id) { sel = { ws: w.id, dir: mv(sel.dir), item: sel.item && { ...sel.item, path: mv(sel.item.path) } }; }
  if (root.kind === "tauri") replaceFiles(await folderEntries(root.path));
  else { useWs(w); files.clear(); await walk(root.handle, ""); }
  useWs(w);
  if (isDir && ![...files.keys()].some((k) => k.startsWith(newRel + "/"))) emptyDirs.add(newRel); // still show a folder without markdown
  for (const d of docs) if (d.wsId === w.id && d.rel && hit(d.rel)) { // keep open documents (and any unsaved edits) but point them at the renamed file
    d.rel = mv(d.rel);
    d.writer = files.get(d.rel)?.writer ?? null;
    d.name = baseName(d.rel);
  }
  renderTree();
  refreshAll();
}

async function commitRename(raw: string) {
  if (!renaming || !root) return;
  const { path: rel, isDir } = renaming, w = ws!;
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
    await moveEntry(rel, newRel, isDir, w);
    renaming = null; renameErr = "";
    renderTree();
    const undo = async () => {
      try { await moveEntry(newRel, rel, isDir, w); toast(`Renamed back to “${old}”`); }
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

async function rescan(w: Ws) {
  if (w.root?.kind !== "tauri") return;
  useWs(w);
  replaceFiles(await folderEntries(w.root.path));
  renderTree();
}

async function deleteEntry(rel: string, isDir: boolean, w: Ws = ws!) {
  useWs(w);
  if (!root) return;
  const name = rel.split("/").pop()!, parent = rel.split("/").slice(0, -1).join("/");
  const hit = (p: string) => p === rel || p.startsWith(rel + "/");
  const hitDocs = docs.filter((d) => d.wsId === w.id && d.rel && hit(d.rel));
  const hitRels = hitDocs.map((d) => d.rel!), prevRel = doc && hitDocs.includes(doc) ? doc.rel : null;
  try {
    let restore: () => Promise<void>;
    if (root.kind === "tauri") {
      const full = trimSlash(root.path) + "/" + rel;
      await tauriInvoke("trash_path", { path: full });
      restore = async () => { await tauriInvoke("restore_path", { path: full }); useWs(w); if (isDir) emptyDirs.add(rel); await rescan(w); };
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
        useWs(w);
        const p = await dirHandle(parent, true);
        await restoreSnap(p, sn);
        if (isDir) { emptyDirs.add(rel); await walk(await p.getDirectoryHandle(name), rel + "/"); }
        else { const fh = await p.getFileHandle(name); files.set(rel, { getText: async () => (await fh.getFile()).text(), writer: fsWriter(fh) }); }
        renderTree();
      };
    }
    useWs(w);
    for (const k of [...files.keys()]) if (hit(k)) files.delete(k);
    for (const k of [...emptyDirs]) if (hit(k)) emptyDirs.delete(k);
    pending = null;
    if (parent) emptyDirs.add(parent); // the folder stays in the tree even if that was its last markdown file
    for (const d of hitDocs) removeDoc(d);
    renderTree();
    const undo = async () => {
      try {
        await restore(); toast(`Restored “${name}”`);
        useWs(w);
        for (const r of hitRels) if (files.has(r)) { const d = await docForRel(w, r); if (d && r === prevRel) activate(d, "none"); }
        if (!doc) { const any = docs.find((d) => d.wsId === w.id); if (any) activate(any, "none"); }
        refreshAll();
      }
      catch (e) { toast("Could not restore: " + String((e as Error).message ?? e)); }
    };
    undoStack.push({ run: undo });
    toast(`Deleted “${name}”`, () => { const i = undoStack.findIndex((u) => u.run === undo); if (i >= 0) undoStack.splice(i, 1); undo(); });
  } catch (e) { toast("Could not delete: " + String((e as Error).message ?? e)); }
}
function undoDelete() { const u = undoStack.pop(); if (u) { hideToast(); u.run(); } }

type Node = { dirs: Map<string, Node>; files: string[] };

const SVG = {
  newfile: '<path d="M4 2.5h4.5l3 3V8M4 2.5v11h4"/><path d="M8.5 2.5v3h3"/><path d="M11.5 10.5v4M9.5 12.5h4"/>',
  newfolder: '<path d="M2 4.7A1.2 1.2 0 0 1 3.2 3.5h2.6l1.3 1.5h5.7A1.2 1.2 0 0 1 14 6.2V8M2 4.7v7.1A1.2 1.2 0 0 0 3.2 13H8"/><path d="M12 10v4M10 12h4"/>',
  close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
  caret: '<path d="M6 4l4 4-4 4"/>',
};
/** a folder's top strip: its name (click to fold it away) plus new file / new folder / close buttons */
function sideHeader(w: Ws): HTMLElement {
  const h = document.createElement("div");
  h.className = "sidehead" + (w.hidden ? " shut" : "");
  h.dataset.ws = w.id;
  const full = w.root?.kind === "tauri" ? trimSlash(w.root.path) : "";
  const name = document.createElement("button");
  name.className = "name"; name.title = full || w.name;
  name.setAttribute("aria-expanded", String(!w.hidden));
  name.innerHTML = `<svg viewBox="0 0 16 16">${SVG.caret}</svg>`;
  name.append(w.name);
  name.onclick = () => { setShut(w, !w.hidden); renderTree(); };
  const acts = document.createElement("div");
  acts.className = "acts";
  const btn = (svg: string, label: string, action: ActionId | null, onclick: () => void, cls = "") => {
    const b = document.createElement("button");
    b.className = "icon " + cls; b.setAttribute("aria-label", label);
    b.innerHTML = `<svg viewBox="0 0 16 16">${svg}</svg>`;
    b.onpointerenter = () => { const k = action ? binding(action) : ""; b.title = k ? `${label} (${pretty(k)})` : label; };
    b.onclick = onclick;
    return b;
  };
  const here = (kind: "file" | "folder") => () => { useWs(w); startNew(sel?.ws === w.id ? sel.dir : "", kind); }; // the folder you last clicked, else its top level
  if (w.root) acts.append(btn(SVG.newfile, "New file", "newFile", here("file")), btn(SVG.newfolder, "New folder", "newFolder", here("folder")));
  acts.append(btn(SVG.close, "Close folder", null, () => void closeFolder(w), "x"));
  h.append(name, acts);
  return h;
}
/** standalone files (not part of a folder) get their own small section when a folder is open too */
function openFilesSection(list: Doc[]): DocumentFragment {
  const f = document.createDocumentFragment();
  const h = document.createElement("div");
  h.className = "sidehead plain";
  const n = document.createElement("span"); n.className = "name"; n.textContent = "Open files";
  h.append(n); f.append(h);
  for (const d of list) {
    const b = document.createElement("button");
    b.className = "file"; b.dataset.doc = d.id; b.style.paddingLeft = "24px";
    b.textContent = d.name; b.title = d.path ?? d.name;
    b.onclick = () => activate(d);
    const x = document.createElement("button");
    x.className = "icon loose-x"; x.setAttribute("aria-label", "Close file"); x.title = "Close file";
    x.innerHTML = `<svg viewBox="0 0 16 16">${SVG.close}</svg>`;
    x.onclick = () => void closeTab(d);
    const row = document.createElement("div");
    row.className = "loose"; row.append(b, x);
    f.append(row);
  }
  return f;
}

function renderTree() {
  const side = $("side");
  const show = wss.length > 0;
  side.hidden = !show;
  $("grip").hidden = !show;
  $("toggleSide").hidden = !show;
  rendering = true;
  side.replaceChildren();
  const keep = ws;
  const loose = docs.filter((d) => !d.wsId);
  if (show && loose.length) side.append(openFilesSection(loose));
  for (const w of wss) {
    useWs(w);
    side.append(sideHeader(w));
    if (!w.hidden) drawTree(w);
  }
  useWs(keep && wss.includes(keep) ? keep : wss[0] ?? null);
  markActive();
  rendering = false;
  const inp = side.querySelector<HTMLInputElement>(".newinput");
  if (inp) { inp.focus(); const stem = Number(inp.dataset.stem); if (stem) inp.setSelectionRange(0, stem); else inp.select(); inp.scrollIntoView({ block: "nearest" }); }
}

function drawTree(w: Ws) {
  const side = $("side");
  const before = side.children.length;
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
    const here = pending?.ws === w.id && pending.dir === prefix.replace(/\/$/, "");
    if (here && pending!.kind === "folder") drawNewRow(depth);
    for (const [name, child] of [...n.dirs].sort((x, y) => x[0].localeCompare(y[0]))) {
      const dirPath = prefix + name;
      const open = !collapsed.has(dirPath);
      if (renaming?.ws === w.id && renaming.isDir && renaming.path === dirPath) { drawRenameRow(depth); if (open) draw(child, dirPath + "/", depth + 1); continue; }
      const b = document.createElement("button");
      b.className = "dir" + (open ? " open" : "");
      b.style.paddingLeft = 8 + depth * 12 + "px";
      b.title = dirPath;
      b.dataset.dir = dirPath; b.dataset.ws = w.id;
      b.innerHTML = '<svg viewBox="0 0 16 16"><path d="M6 4l4 4-4 4"/></svg>';
      b.append(name);
      b.onclick = () => { useWs(w); open ? collapsed.add(dirPath) : collapsed.delete(dirPath); saveCollapsed(); renderTree(); };
      side.append(b);
      if (open) draw(child, dirPath + "/", depth + 1);
    }
    if (here && pending!.kind === "file") drawNewRow(depth);
    for (const path of n.files) {
      if (renaming?.ws === w.id && !renaming.isDir && renaming.path === path) { drawRenameRow(depth); continue; }
      const b = document.createElement("button");
      b.className = "file";
      b.dataset.path = path; b.dataset.ws = w.id;
      b.style.paddingLeft = 8 + depth * 12 + 16 + "px";
      b.textContent = path.split("/").pop()!;
      b.title = path;
      b.onclick = () => void openRel(w, path, "push", true);
      b.ondblclick = () => { const d = docs.find((x) => x.wsId === w.id && x.rel === path); if (d) pin(d); };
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
    onInput: (v) => { pendingValue = v; pendingErr = ""; }, commit: (v) => { useWs(w); return commitNew(v); }, cancel: cancelNew, live: () => !!pending,
  });
  const drawRenameRow = (depth: number) => {
    const n = renameValue, dot = n.lastIndexOf(".");
    drawEditRow(depth, !renaming!.isDir, {
      value: n, err: renameErr, label: "New name", stem: !renaming!.isDir && dot > 0 ? dot : 0,
      onInput: (v) => { renameValue = v; renameErr = ""; }, commit: (v) => { useWs(w); return commitRename(v); }, cancel: cancelRename, live: () => !!renaming,
    });
  };
  draw(treeRoot, "", 0);
  if (side.children.length === before) { const h = document.createElement("div"); h.className = "side-empty"; h.textContent = w.root ? "Empty folder. Use the buttons above or right-click to add a file or folder." : "No markdown files in this folder."; side.append(h); }
}

// make sure the folders above `path` are expanded (e.g. after following a link)
function reveal(path: string) {
  const parts = path.split("/").slice(0, -1);
  let changed = false;
  for (let i = 1; i <= parts.length; i++) changed = collapsed.delete(parts.slice(0, i).join("/")) || changed;
  if (ws?.hidden) { setShut(ws, false); changed = true; }
  if (changed) { saveCollapsed(); renderTree(); }
}

let looseSig = "";
function markActive() {
  markSel();
  document.querySelectorAll<HTMLElement>("#side .file").forEach((b) => b.classList.toggle("active",
    b.dataset.doc ? b.dataset.doc === doc?.id : !!doc?.wsId && b.dataset.ws === doc.wsId && b.dataset.path === doc.rel));
  ($("back") as HTMLButtonElement).disabled = history.length === 0;
  ($("forward") as HTMLButtonElement).disabled = fwd.length === 0;
}

function back() { const d = docById(history[history.length - 1]); if (d) activate(d, "back"); }
function forward() { const d = docById(fwd[fwd.length - 1]); if (d) activate(d, "forward"); }

// --- refreshing what depends on the open documents ---
function refreshCrumb() {
  $("name").textContent = doc ? (doc.rel ?? doc.name) : "";
  $("dirty").hidden = !doc || !isDirty(doc);
}
function refreshDirty() {
  $("dirty").hidden = !doc || !isDirty(doc);
  for (const el of $("tabs").querySelectorAll<HTMLElement>(".tab")) { const d = docById(el.dataset.id); el.classList.toggle("dirty", !!d && isDirty(d)); }
}
function refreshAll() {
  renderTabs(); refreshCrumb();
  const sig = docs.filter((d) => !d.wsId).map((d) => d.id + d.name).join();
  if (sig !== looseSig) { looseSig = sig; renderTree(); } else markActive();
  saveSessionSoon();
}

$("preview").addEventListener("click", (ev) => {
  const a = (ev.target as HTMLElement).closest("a");
  if (!a) return;
  const href = a.getAttribute("href") || "";
  if (!href || href.startsWith("#")) return;
  ev.preventDefault();
  ev.stopPropagation();
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) { window.open(href, "_blank", "noopener"); return; }
  const w = wsById(doc?.wsId);
  if (!w || !doc?.rel) { alert("Open a folder first to follow relative links."); return; }
  const target = decodeURIComponent(new URL(href, "http://x/" + doc.rel).pathname).replace(/^\//, "");
  if (w.files.has(target)) void openRel(w, target);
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
  // the handles must be requested while the event is still live, before any await
  const dropped = Array.from(e.dataTransfer!.items).filter((i) => i.kind === "file")
    .map((i) => ({ h: (i as any).getAsFileSystemHandle?.() as Promise<any> | undefined, f: i.getAsFile() }));
  try {
    for (const it of dropped) {
      const h = (await it.h) ?? null;
      if (h?.kind === "directory") await folderAdded(await addFsFolder(h));
      else if (h?.kind === "file") await openHandle(h);
      else if (it.f) await openFileObject(it.f);
    }
  } catch (err) { console.error(err); }
});

// --- in-app "save changes?" prompt ---
const askDlg = $<HTMLDialogElement>("ask");
function askSave(names: string[]): Promise<"save" | "discard" | "cancel"> {
  $("ask-title").textContent = names.length === 1 ? `Save changes to ${names[0]}?` : `Save changes to ${names.length} documents?`;
  $("ask-msg").textContent = names.length === 1 ? "Your changes will be lost if you don't save them." : "These have changes that will be lost if you don't save them:";
  const ul = $("ask-list");
  ul.replaceChildren(...(names.length > 1 ? names.map((n) => Object.assign(document.createElement("li"), { textContent: n })) : []));
  ul.hidden = names.length < 2;
  $("ask-save").textContent = canWrite ? "Save" : "Download";
  return new Promise((res) => {
    askDlg.returnValue = "cancel";
    const done = () => { askDlg.removeEventListener("close", done); res(askDlg.returnValue as "save" | "discard" | "cancel"); };
    askDlg.addEventListener("close", done);
    askDlg.showModal();
    $("ask-save").focus();
  });
}
$("ask-save").onclick = () => { askDlg.returnValue = "save"; askDlg.close(); };
$("ask-discard").onclick = () => { askDlg.returnValue = "discard"; askDlg.close(); };
$("ask-cancel").onclick = () => { askDlg.returnValue = "cancel"; askDlg.close(); };
askDlg.addEventListener("cancel", () => { askDlg.returnValue = "cancel"; });

// --- quick switcher: jump to any file in any open folder ---
const qs = $<HTMLDialogElement>("qs"), qsIn = $<HTMLInputElement>("qs-in"), qsList = $("qs-list");
type Hit = { name: string; where: string; go: () => void | Promise<void>; open: boolean };
let qsHits: Hit[] = [], qsSel = 0;
/** every query character must appear in order; consecutive and word-start matches rank higher */
function fuzzy(q: string, t: string): number {
  const L = t.toLowerCase(); let pos = 0, score = 0, last = -2;
  for (const ch of q) {
    const i = L.indexOf(ch, pos); if (i < 0) return -1;
    score += i === last + 1 ? 3 : 1; if (i === 0 || "/-_. ".includes(L[i - 1])) score += 2;
    last = i; pos = i + 1;
  }
  return score - L.length * 0.01;
}
function allHits(): Hit[] {
  const out: Hit[] = [];
  for (const d of docs) if (!d.wsId) out.push({ name: d.name, where: d.path ? d.path.split(/[\\/]/).slice(-2, -1)[0] ?? "" : "Open file", go: () => activate(d), open: true });
  for (const w of wss) for (const rel of [...w.files.keys()].sort()) {
    const dir = rel.split("/").slice(0, -1).join("/");
    out.push({ name: baseName(rel), where: dir ? `${w.name}/${dir}` : w.name, go: () => openRel(w, rel), open: docs.some((d) => d.wsId === w.id && d.rel === rel) });
  }
  return out;
}
function drawQs() {
  const q = qsIn.value.trim().toLowerCase();
  const all = allHits();
  qsHits = q
    ? all.map((h) => ({ h, s: Math.max(fuzzy(q, h.name), fuzzy(q, h.where + "/" + h.name) - 1) })).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s).map((x) => x.h)
    : [...all].sort((a, b) => Number(b.open) - Number(a.open));
  qsHits = qsHits.slice(0, 60);
  qsSel = Math.min(qsSel, Math.max(0, qsHits.length - 1));
  qsList.replaceChildren(...qsHits.map((h, i) => {
    const li = document.createElement("li");
    li.className = (i === qsSel ? "sel " : "") + (h.open ? "open" : ""); li.setAttribute("role", "option");
    const n = document.createElement("span"); n.className = "qn"; n.textContent = h.name;
    const w = document.createElement("span"); w.className = "qw"; w.textContent = h.where;
    li.append(n, w);
    li.onpointermove = () => { if (qsSel !== i) { qsSel = i; markQs(); } };
    li.onclick = () => pickQs(i);
    return li;
  }));
  if (!qsHits.length) { const e = document.createElement("li"); e.className = "none"; e.textContent = wss.length || docs.length ? "No matching files" : "Open a folder to search its files"; qsList.append(e); }
}
function markQs() {
  qsList.querySelectorAll("li").forEach((li, i) => li.classList.toggle("sel", i === qsSel));
  qsList.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
}
function pickQs(i: number) { const h = qsHits[i]; if (!h) return; qs.close(); void h.go(); }
function openSwitcher() {
  if (askDlg.open || dlg.open) return;
  qsIn.value = ""; qsSel = 0; drawQs();
  qs.showModal(); qsIn.focus();
}
qsIn.addEventListener("input", () => { qsSel = 0; drawQs(); });
qsIn.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (qsHits.length) { qsSel = (qsSel + (e.key === "ArrowDown" ? 1 : -1) + qsHits.length) % qsHits.length; markQs(); } }
  else if (e.key === "Enter") { e.preventDefault(); pickQs(qsSel); }
});
qs.addEventListener("pointerdown", (e) => { if (e.target === qs) qs.close(); }); // click on the backdrop

// --- tab strip (only shown once two or more documents are open) ---
const tabsEl = $("tabs");
const tabInd = document.createElement("i");
tabInd.className = "tab-ind";
let tabsReady = false;
function renderTabs() {
  const show = docs.length > 1;
  tabsEl.hidden = !show;
  document.body.classList.toggle("has-tabs", show);
  tabsEl.replaceChildren();
  if (!show) return;
  const seen = new Set<string>(), clash = new Set<string>(); // names that appear on more than one tab
  for (const d of docs) (seen.has(d.name) ? clash : seen).add(d.name);
  docs.forEach((d, i) => {
    const t = document.createElement("div");
    t.className = "tab" + (d === doc ? " active" : "") + (isDirty(d) ? " dirty" : "") + (d.preview ? " preview" : "");
    t.dataset.id = d.id; t.setAttribute("role", "tab"); t.setAttribute("aria-selected", String(d === doc));
    t.title = (d.path ?? d.rel ?? d.name) + (i < 9 ? `  (Ctrl+${i + 1})` : "");
    const l = document.createElement("span"); l.className = "tl"; l.textContent = d.name;
    if (clash.has(d.name)) { const c = docContext(d); if (c) { const e = document.createElement("em"); e.textContent = c; l.append(e); } }
    const x = document.createElement("button");
    x.className = "tx"; x.tabIndex = -1; x.setAttribute("aria-label", "Close tab");
    x.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg><b></b>';
    x.onclick = (e) => { e.stopPropagation(); void closeTab(d); };
    t.append(l, x);
    t.ondblclick = (e) => { if (!(e.target as Element).closest(".tx")) pin(d); };
    t.onauxclick = (e) => { if (e.button === 1) { e.preventDefault(); void closeTab(d); } };
    t.onmousedown = (e) => { if (e.button === 1) e.preventDefault(); };
    t.onpointerdown = (e) => { if (e.button === 0 && !(e.target as Element).closest(".tx")) startTabDrag(e, t, d); };
    tabsEl.append(t);
  });
  tabsEl.append(tabInd);
  placeTabInd(); fadeTabs();
  tabsEl.querySelector<HTMLElement>(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
/** where a document lives, shown faintly beside its name when two tabs share a name */
function docContext(d: Doc): string {
  const w = wsById(d.wsId);
  if (w && d.rel) { const dir = d.rel.split("/").slice(0, -1).pop(); return dir ? `${w.name}/${dir}` : w.name; }
  if (d.path) return d.path.split(/[\\/]/).slice(-2, -1)[0] ?? "";
  return "";
}
function placeTabInd() {
  const a = tabsEl.querySelector<HTMLElement>(".tab.active");
  if (!a) { tabInd.style.opacity = "0"; return; }
  tabInd.style.opacity = "1";
  tabInd.style.width = a.offsetWidth + "px";
  tabInd.style.transform = `translateX(${a.offsetLeft}px)`;
  if (!tabsReady) { tabsReady = true; requestAnimationFrame(() => tabsEl.classList.add("ready")); }
}
function fadeTabs() {
  tabsEl.classList.toggle("fade-l", tabsEl.scrollLeft > 1);
  tabsEl.classList.toggle("fade-r", tabsEl.scrollLeft + tabsEl.clientWidth < tabsEl.scrollWidth - 1);
}
tabsEl.addEventListener("scroll", fadeTabs, { passive: true });
tabsEl.addEventListener("wheel", (e) => { if (e.deltaY && !e.deltaX) { tabsEl.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
new ResizeObserver(() => { placeTabInd(); fadeTabs(); }).observe(tabsEl);

/** a click activates; moving past a few pixels drags the tab to a new place */
function startTabDrag(e: PointerEvent, el: HTMLElement, d: Doc) {
  const x0 = e.clientX; let dragging = false;
  const move = (m: PointerEvent) => {
    if (!dragging) { if (Math.abs(m.clientX - x0) < 5) return; dragging = true; el.classList.add("drag"); tabsEl.classList.add("dragging"); }
    el.style.transform = `translateX(${m.clientX - x0}px)`;
    const mine = el.getBoundingClientRect(), mid = mine.left + mine.width / 2;
    for (const o of Array.from(tabsEl.querySelectorAll<HTMLElement>(".tab"))) {
      if (o === el) continue;
      const r = o.getBoundingClientRect(), c = r.left + r.width / 2;
      const after = el.compareDocumentPosition(o) & Node.DOCUMENT_POSITION_FOLLOWING;
      if ((after && mid > c) || (!after && mid < c)) { // swapped places: keep the dragged tab under the pointer
        const before = el.getBoundingClientRect().left;
        if (after) o.after(el); else o.before(el);
        const shift = el.getBoundingClientRect().left - before;
        el.style.transform = `translateX(${m.clientX - x0 - shift}px)`;
        break;
      }
    }
  };
  const up = () => {
    window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up);
    if (!dragging) { activate(d); return; }
    const order = Array.from(tabsEl.querySelectorAll<HTMLElement>(".tab")).map((t) => docById(t.dataset.id)!);
    docs.splice(0, docs.length, ...order);
    renderTabs(); saveSessionSoon();
  };
  window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
}

// --- session: reopen the same folders and files next launch (desktop only) ---
let sessionLocked = false, sessionTimer = 0;
type Session = { folders: string[]; tabs: ({ f: string } | { w: string; r: string })[]; active: number };
function saveSession() {
  if (!isTauri || sessionLocked || settings.restore === false) return;
  const folders = wss.flatMap((w) => (w.root?.kind === "tauri" ? [w.root.path] : []));
  const tabs: Session["tabs"] = [];
  let active = -1;
  for (const d of docs) {
    const w = wsById(d.wsId);
    const entry = w?.root?.kind === "tauri" && d.rel ? { w: w.root.path, r: d.rel } : d.path ? { f: d.path } : null;
    if (!entry) continue;
    if (d === doc) active = tabs.length;
    tabs.push(entry);
  }
  try { localStorage.setItem("mmdv-session", JSON.stringify({ folders, tabs, active } satisfies Session)); } catch { /* storage unavailable */ }
}
function saveSessionSoon() { clearTimeout(sessionTimer); sessionTimer = window.setTimeout(saveSession, 400); }
async function restoreSession() {
  let ses: Session | null = null;
  try { ses = JSON.parse(localStorage.getItem("mmdv-session") || "null"); } catch { /* ignore */ }
  if (!ses) return;
  for (const f of ses.folders ?? []) { try { await addTauriFolder(f); } catch { /* folder is gone */ } }
  const made: (Doc | null)[] = [];
  for (const t of ses.tabs ?? []) {
    try {
      if ("f" in t) made.push(await docForFile(t.f));
      else { const w = wss.find((x) => x.root?.kind === "tauri" && trimSlash(x.root.path) === trimSlash(t.w)); made.push(w ? await docForRel(w, t.r) : null); }
    } catch { made.push(null); } // the file moved or was deleted since last time
  }
  if (wss.length) { useWs(wss[0]); if (!settings.sideOpen) { settings.sideOpen = true; persist(); applySide(); } }
  const pick = made[ses.active] ?? made.find(Boolean) ?? null;
  if (pick) activate(pick, "none"); else { renderTree(); refreshAll(); }
}

// --- live reload: pick up changes made to open files (and new files in folders) by other programs ---
async function diskText(d: Doc): Promise<string | null> {
  try {
    if (d.path && isTauri) return await tauriInvoke<string>("read_text", { path: d.path });
    const w = wsById(d.wsId);
    const e = w && d.rel ? w.files.get(d.rel) : null;
    if (e) return await e.getText();
    if (d.fsHandle) return await (await d.fsHandle.getFile()).text();
  } catch { /* file is gone or locked: leave the open copy alone */ }
  return null;
}
let watching = false;
async function checkDisk() {
  if (watching || document.hidden) return;
  watching = true;
  try {
    for (const d of [...docs]) {
      if (isDirty(d) || !docs.includes(d)) continue; // never overwrite unsaved edits
      const t = await diskText(d);
      if (t === null || t === d.savedText || isDirty(d)) continue;
      d.text = d.savedText = t; d.cmState = undefined;
      if (d === doc) { stash(d); paintDoc(d); toast(`${d.name} updated from disk`); }
    }
    let treeChanged = false;
    for (const w of [...wss]) {
      if (w.root?.kind !== "tauri" || pending?.ws === w.id || renaming?.ws === w.id) continue;
      const next = await folderEntries(w.root.path).catch(() => null);
      if (!next) continue;
      const a = [...next.keys()].sort().join("\n"), b = [...w.files.keys()].sort().join("\n");
      if (a !== b) { const keep = ws; useWs(w); replaceFiles(next); useWs(keep); treeChanged = true; }
    }
    if (treeChanged) renderTree();
  } finally { watching = false; }
}
window.setInterval(checkDisk, 2000);
window.addEventListener("focus", () => void checkDisk());

// --- wire up ---
$("open").onclick = open;
$("e-open").onclick = open;
$("e-folder").onclick = () => void openFolder();
$("e-new").onclick = newUntitled;
$("toggleSide").onclick = toggleSide;
$("sync").onclick = toggleSync;
$("folder").onclick = () => void openFolder();
$("back").onclick = back;
$("forward").onclick = forward;
$("save").onclick = () => void save();
document.querySelectorAll<HTMLButtonElement>("#modes button").forEach((b) => (b.onclick = () => setMode(b.dataset.mode as Mode)));
const dlg = $<HTMLDialogElement>("dlg");
/** with autosave on there is nothing to save by hand, so the Save button steps aside (Ctrl+S still works) */
function applySaveVisibility() { $("save").hidden = settings.autosave && canWrite; }
const auto = $<HTMLInputElement>("autosave");
auto.checked = settings.autosave;
applySaveVisibility();
auto.onchange = () => { settings.autosave = auto.checked; persist(); applySaveVisibility(); if (auto.checked && canWrite) for (const d of docs) if (isDirty(d) && d.writer) void save(d); };
const restoreBox = $<HTMLInputElement>("restore");
if (isTauri) $("restoreRow").hidden = false;
restoreBox.checked = settings.restore !== false;
restoreBox.onchange = () => { settings.restore = restoreBox.checked; persist(); };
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
let sel: { ws: string; dir: string; item?: { path: string; isDir: boolean } } | null = null;
function markSel() {
  document.querySelectorAll<HTMLElement>("#side .dir").forEach((b) => b.classList.toggle("sel", !!sel?.item?.isDir && sel.ws === b.dataset.ws && sel.item.path === b.dataset.dir));
}
window.addEventListener("pointerdown", (e) => {
  const t = e.target as Element;
  if (t.closest("#ctx") || t.closest("#side .newrow") || t.closest("#side .sidehead") || t.closest("dialog")) return;
  const el = t.closest<HTMLElement>("#side .file, #side .dir");
  if (el?.dataset.doc) sel = null;                                   // a standalone file in the "Open files" list
  else if (el?.classList.contains("dir")) { useWs(wsById(el.dataset.ws)); sel = { ws: el.dataset.ws!, dir: el.dataset.dir!, item: { path: el.dataset.dir!, isDir: true } }; }
  else if (el) { useWs(wsById(el.dataset.ws)); const p = el.dataset.path!; sel = { ws: el.dataset.ws!, dir: p.split("/").slice(0, -1).join("/"), item: { path: p, isDir: false } }; }
  else if (t.closest("#side") && ws) sel = { ws: ws.id, dir: "" };   // empty space in the sidebar = the top level of the current folder
  else sel = null;
  markSel();
}, true);

/** the folder a new file/folder goes into: the focused sidebar item, else what you last clicked, else the open file's folder */
function targetDir(t: Element): string {
  const item = t.closest?.<HTMLElement>("#side .file, #side .dir");
  if (item && !item.dataset.doc) { useWs(wsById(item.dataset.ws)); return item.classList.contains("dir") ? item.dataset.dir! : item.dataset.path!.split("/").slice(0, -1).join("/"); }
  if (sel) { useWs(wsById(sel.ws)); return sel.dir; }
  const w = wsById(doc?.wsId);
  if (w && doc?.rel) { useWs(w); return doc.rel.split("/").slice(0, -1).join("/"); }
  return "";
}
const dialogOpen = () => !!document.querySelector("dialog[open]");
function cycleTab(step: number) {
  if (docs.length < 2 || !doc) return;
  activate(docs[(docs.indexOf(doc) + step + docs.length) % docs.length]);
}
/** return false when the key wasn't used, so the browser keeps its normal behaviour (e.g. Delete while typing) */
const run: Record<ActionId, (t: Element) => boolean | void> = {
  open: () => void open(), save: () => void save(), cycle: () => cycleMode(1), cycleBack: () => cycleMode(-1),
  sync: () => toggleSync(), sidebar: () => toggleSide(), back: () => void back(), forward: () => void forward(),
  switcher: () => { if (askDlg.open || dlg.open) return false; openSwitcher(); },
  newTab: () => { if (dialogOpen()) return false; newUntitled(); },
  closeTab: () => { if (!doc || dialogOpen()) return false; void closeTab(doc); },
  nextTab: () => { if (docs.length < 2 || dialogOpen()) return false; cycleTab(1); },
  prevTab: () => { if (docs.length < 2 || dialogOpen()) return false; cycleTab(-1); },
  newFile: (t) => { if (!wss.length) { if (dialogOpen()) return false; newUntitled(); return; } const d = targetDir(t); if (root) startNew(d, "file"); },
  newFolder: (t) => { if (!wss.length) return false; const d = targetDir(t); if (!root) return false; startNew(d, "folder"); },
  rename: (t) => {
    if (!wss.length || t.closest("dialog") || t.matches("input, textarea")) return false;
    const item = t.closest<HTMLElement>("#side .file, #side .dir");
    if (item?.dataset.doc) return false;
    if (item) { useWs(wsById(item.dataset.ws)); const dir = item.classList.contains("dir"); startRename((dir ? item.dataset.dir : item.dataset.path)!, dir); return; }
    if (sel?.item) { useWs(wsById(sel.ws)); startRename(sel.item.path, sel.item.isDir); return; }
    const w = wsById(doc?.wsId);
    if (w && doc?.rel) { useWs(w); startRename(doc.rel, false); return; }
    return false;
  },
  delete: (t) => {
    if (!wss.length || t.closest("dialog")) return false;
    if (t.matches("input, textarea")) return false;
    const item = t.closest<HTMLElement>("#side .file, #side .dir");
    if (item?.dataset.doc) return false;
    if (item) { useWs(wsById(item.dataset.ws)); const dir = item.classList.contains("dir"); void deleteEntry((dir ? item.dataset.dir : item.dataset.path)!, dir); return; }
    if (sel?.item) { useWs(wsById(sel.ws)); void deleteEntry(sel.item.path, sel.item.isDir); return; }
    // not on a sidebar item: only act with a modifier (a bare Delete belongs to the editor), and only on the open file
    const w = wsById(doc?.wsId);
    if (/^(Ctrl|Alt)\+/.test(binding("delete")) && w && doc?.rel) { void deleteEntry(doc.rel, false, w); return; }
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
  if (/^Ctrl\+[1-9]$/.test(combo) && docs.length && !dialogOpen()) { // jump to a tab by number; 9 is always the last one
    e.preventDefault(); activate(combo === "Ctrl+9" ? docs[docs.length - 1] : docs[Number(combo.slice(5)) - 1] ?? docs[docs.length - 1]); return;
  }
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
  const tabEl = t.closest<HTMLElement>("#tabs .tab");
  if (tabEl) {
    const d = docById(tabEl.dataset.id);
    if (d) {
      const others = docs.filter((o) => o !== d);
      showMenu(e.clientX, e.clientY, [
        { title: d.name, icon: "file" },
        "sep",
        ...(d.writer || !canWrite ? [{ icon: "save", label: "Save", hint: hintFor("save"), run: () => void save(d) }] : []),
        { icon: "file", label: "Close", hint: hintFor("closeTab"), run: () => void closeTab(d) },
        { icon: "file", label: "Close others", disabled: !others.length, run: () => void closeMany(others) },
        { icon: "file", label: "Close tabs to the right", disabled: docs.indexOf(d) === docs.length - 1, run: () => void closeMany(docs.slice(docs.indexOf(d) + 1)) },
        "sep",
        { icon: "copy", label: "Copy name", run: () => navigator.clipboard.writeText(d.name) },
        ...(d.path || d.rel ? [{ icon: "copy", label: "Copy path", run: () => navigator.clipboard.writeText(d.path ?? d.rel!) }] : []),
      ]);
      return;
    }
  }
  const headEl = t.closest<HTMLElement>("#side .sidehead[data-ws]");
  if (headEl) { // a folder's header: manage the folder itself (nothing here deletes files)
    const w = wsById(headEl.dataset.ws);
    if (w) {
      showMenu(e.clientX, e.clientY, [
        { title: w.name, icon: "folder" },
        "sep",
        ...(w.root ? [
          { heading: "Create" },
          { icon: "newfile", label: "New file", run: () => { useWs(w); startNew("", "file"); } },
          { icon: "newfolder", label: "New folder", run: () => { useWs(w); startNew("", "folder"); } },
          "sep" as const,
        ] : []),
        { icon: "folder", label: w.hidden ? "Expand" : "Collapse", run: () => { setShut(w, !w.hidden); renderTree(); } },
        ...(wss.length > 1 ? [{ icon: "folder", label: "Collapse the other folders", run: () => { for (const o of wss) setShut(o, o !== w); renderTree(); } }] : []),
        { icon: "folder", label: "Remove from sidebar", run: () => void closeFolder(w) },
      ]);
      return;
    }
  }
  const dirEl = t.closest<HTMLElement>("#side .dir");
  if (dirEl && wsById(dirEl.dataset.ws)?.root) { // a folder in the sidebar: create something inside it
    const dir = dirEl.dataset.dir!, w = wsById(dirEl.dataset.ws)!;
    showMenu(e.clientX, e.clientY, [
      { title: dir.split("/").pop()!, icon: "folder" },
      "sep",
      { heading: "Create" },
      { icon: "newfile", label: "New file", hint: hintFor("newFile"), run: () => { useWs(w); startNew(dir, "file"); } },
      { icon: "newfolder", label: "New folder", hint: hintFor("newFolder"), run: () => { useWs(w); startNew(dir, "folder"); } },
      "sep",
      { heading: "Manage" },
      { icon: "rename", label: "Rename", hint: hintFor("rename"), run: () => { useWs(w); startRename(dir, true); } },
      { icon: "trash", label: "Delete", hint: hintFor("delete"), run: () => void deleteEntry(dir, true, w) },
    ]);
    return;
  }
  if (file) { // a file in the sidebar gets its own small menu: only things that make sense for that file
    const fw = wsById(file.dataset.ws);
    const loose = file.dataset.doc ? docById(file.dataset.doc) : null;
    const path = file.dataset.path ?? loose?.path ?? undefined;
    showMenu(e.clientX, e.clientY, [
      { title: path?.split("/").pop() ?? "", icon: "file" },
      "sep",
      { icon: "file", label: "Open", run: () => file.click() },
      "sep",
      { heading: "Copy" },
      { icon: "copy", label: "Copy file name", run: () => navigator.clipboard.writeText(file.textContent || "") },
      ...(path ? [{ icon: "copy", label: "Copy path", run: () => navigator.clipboard.writeText(path) }] : []),
      ...(loose ? ["sep" as const, { icon: "file", label: "Close", hint: hintFor("closeTab"), run: () => void closeTab(loose) }] : []),
      ...(path && fw?.root && !loose ? ["sep" as const, { heading: "Manage" }, { icon: "rename", label: "Rename", hint: hintFor("rename"), run: () => { useWs(fw); startRename(path, false); } }, { icon: "trash", label: "Delete", hint: hintFor("delete"), run: () => void deleteEntry(path, false, fw) }] : []),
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
      ...(wss.length > 0 ? [
        { icon: "sidebar", label: settings.sideOpen ? "Hide sidebar" : "Show sidebar", hint: hintFor("sidebar"), run: () => toggleSide() },
        { icon: "sidebar", label: settings.sidePos === "right" ? "Move sidebar to the left" : "Move sidebar to the right", run: () => setSidePos(settings.sidePos === "right" ? "left" : "right") },
      ] : []),
    );
  }
  group(
    { heading: "File" },
    ...(!noDoc ? [{ icon: "save", label: "Save", hint: hintFor("save"), run: () => save() }] : []),
    { icon: "file", label: "Open file…", hint: hintFor("open"), run: () => open() },
    { icon: "folder", label: "Add folder…", run: () => void openFolder() },
    ...(wss.length ? [{ icon: "folder", label: "Open folder, replacing the others…", run: () => void openFolder(true) }] : []),
  );
  group({ heading: "App" }, { icon: "settings", label: "Settings", run: () => dlg.showModal() });
  showMenu(e.clientX, e.clientY, items);
});
if (!isTauri) window.addEventListener("beforeunload", (e) => { if (docs.some(isDirty)) e.preventDefault(); });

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
      try {
        for (const p of ev.payload.paths) {
          if (await tauriInvoke<boolean>("is_dir", { path: p })) await folderAdded(await addTauriFolder(p));
          else await openFilePath(p);
        }
      } catch (err) { console.error(err); alert("Could not open: " + err); }
    }
  });
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().onCloseRequested(async (ev) => {
    ev.preventDefault();
    saveSession(); // remember the tabs before anything is asked or closed
    if (await closeMany([...docs])) { sessionLocked = true; await getCurrentWindow().destroy(); }
  });
  // another launch of MMDV (double-clicking a .md file) forwards its files here instead of opening a second window
  const { listen } = await import("@tauri-apps/api/event");
  await listen<string[]>("open-paths", async (ev) => {
    for (const p of ev.payload) {
      try {
        if (await tauriInvoke<boolean>("is_dir", { path: p })) await folderAdded(await addTauriFolder(p));
        else await openFilePath(p);
      } catch (err) { console.error(err); }
    }
  });
  if (settings.restore !== false) await restoreSession();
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
