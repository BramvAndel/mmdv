use std::fs;
use std::path::Path;

#[tauri::command]
fn read_text(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))
}

#[tauri::command]
fn write_text(path: String, text: String) -> Result<(), String> {
    fs::write(&path, text).map_err(|e| format!("{path}: {e}"))
}

/// Creates an empty file (and any missing parent folders); fails if it already exists.
#[tauri::command]
fn create_file(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{path}: {e}"))?;
    }
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(p)
        .map(|_| ())
        .map_err(|e| format!("{path}: {e}"))
}

/// Creates a folder; fails if something with that name already exists.
#[tauri::command]
fn create_dir(path: String) -> Result<(), String> {
    if Path::new(&path).exists() {
        return Err(format!("{path}: already exists"));
    }
    fs::create_dir_all(&path).map_err(|e| format!("{path}: {e}"))
}

/// Normalises separators so a '/'-joined path matches what the OS reports.
fn native(path: &str) -> std::path::PathBuf {
    Path::new(path).components().collect()
}

/// Sends a file or folder to the Recycle Bin (so it can be restored, also from Explorer).
#[tauri::command]
fn trash_path(path: String) -> Result<(), String> {
    trash::delete(native(&path)).map_err(|e| format!("{path}: {e}"))
}

/// Renames (moves within the same folder) a file or folder; never overwrites an existing item.
#[tauri::command]
fn rename_path(from: String, to: String) -> Result<(), String> {
    let (a, b) = (native(&from), native(&to));
    let same = a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase();
    if !same && b.exists() {
        return Err(format!("“{}” already exists", b.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()));
    }
    std::fs::rename(&a, &b).map_err(|e| format!("{from}: {e}"))
}

/// Puts the most recently trashed item with this original path back where it was.
#[tauri::command]
fn restore_path(path: String) -> Result<(), String> {
    let p = native(&path);
    let name = p.file_name().ok_or("no file name")?.to_os_string();
    let parent = p.parent().ok_or("no parent folder")?.to_path_buf();
    let norm = |s: &Path| s.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_lowercase();
    let want = norm(&parent);
    let mut items: Vec<_> = trash::os_limited::list()
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|i| i.name == name && norm(&i.original_parent) == want)
        .collect();
    items.sort_by_key(|i| i.time_deleted);
    let item = items.pop().ok_or("not found in the Recycle Bin")?;
    trash::os_limited::restore_all([item]).map_err(|e| format!("{path}: {e}"))
}

#[tauri::command]
fn is_dir(path: String) -> bool {
    Path::new(&path).is_dir()
}

/// Path of a file passed on the command line (e.g. double-clicking a .md file).
#[tauri::command]
fn launch_path() -> Option<String> {
    std::env::args()
        .skip(1)
        .find(|a| !a.starts_with('-') && Path::new(a).is_file())
}

/// All markdown files below `dir`, as '/'-separated paths relative to it.
#[tauri::command]
fn list_md(dir: String) -> Result<Vec<String>, String> {
    fn walk(base: &Path, rel: &str, depth: usize, out: &mut Vec<String>) -> std::io::Result<()> {
        if depth > 16 {
            return Ok(());
        }
        for entry in fs::read_dir(base.join(rel))? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                continue;
            }
            let child = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let ty = entry.file_type()?;
            if ty.is_dir() {
                walk(base, &child, depth + 1, out)?;
            } else if ty.is_file() {
                let lower = name.to_lowercase();
                if lower.ends_with(".md") || lower.ends_with(".markdown") {
                    out.push(child);
                }
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(Path::new(&dir), "", 0, &mut out).map_err(|e| format!("{dir}: {e}"))?;
    out.sort();
    Ok(out)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // a second launch (e.g. double-clicking another .md file) hands its files to the window that is already open
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            use tauri::{Emitter, Manager};
            let paths: Vec<String> = args.into_iter().skip(1).filter(|a| !a.starts_with('-') && Path::new(a).exists()).collect();
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
                let _ = w.emit("open-paths", paths);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![read_text, write_text, is_dir, launch_path, list_md, create_file, create_dir, trash_path, restore_path, rename_path])
        .run(tauri::generate_context!())
        .expect("error while running MMDV");
}
