mod ocr;

use serde::Serialize;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Manager, State};
use uuid::Uuid;

#[derive(Default)]
struct ApprovedPaths(Mutex<HashSet<PathBuf>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CloudPathCheck {
    is_cloud_synced: bool,
    provider: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WatchFolderFileEntry {
    file_name: String,
    byte_size: u64,
}

const ALLOWED_WATCH_EXTENSIONS: &[&str] = &[
    "pdf", "png", "jpg", "jpeg", "webp", "csv", "xlsx", "xml", "zip",
];

fn normalize_path_for_allowlist(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) {
        return canon;
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(parent_canon) = fs::canonicalize(parent) {
            return parent_canon.join(name);
        }
    }
    path.to_path_buf()
}

fn approve_path(state: &State<ApprovedPaths>, path: &Path) {
    let norm = normalize_path_for_allowlist(path);
    if let Ok(mut set) = state.0.lock() {
        set.insert(norm);
    }
}

fn ensure_approved(state: &State<ApprovedPaths>, path: &Path) -> Result<PathBuf, String> {
    let norm = normalize_path_for_allowlist(path);
    let set = state.0.lock().map_err(|_| "ApprovedPaths lock poisoned".to_string())?;
    if !set.contains(&norm) {
        return Err("PATH_NOT_APPROVED: select this path via the native picker first".to_string());
    }
    Ok(norm)
}

fn detect_cloud_provider(path_str: &str) -> Option<String> {
    let lower = path_str.replace('\\', "/").to_lowercase();
    let checks = [
        ("onedrive", "OneDrive"),
        ("dropbox", "Dropbox"),
        ("google drive", "Google Drive"),
        ("googledrive", "Google Drive"),
        ("my drive", "Google Drive"),
        ("iclouddrive", "iCloud Drive"),
        ("icloud drive", "iCloud Drive"),
    ];
    for (needle, label) in checks {
        if lower.contains(needle) {
            return Some(label.to_string());
        }
    }
    None
}

fn validate_rel_path(raw: &str) -> Result<PathBuf, String> {
    let cleaned = raw.replace('\\', "/");
    if cleaned.is_empty() || cleaned.starts_with('/') || cleaned.contains('\0') {
        return Err(format!("Invalid relative vault path: {raw}"));
    }
    if cleaned.len() >= 2 && cleaned.as_bytes()[1] == b':' {
        return Err(format!("Absolute drive path rejected: {raw}"));
    }
    let mut out = PathBuf::new();
    for comp in Path::new(&cleaned).components() {
        match comp {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            _ => return Err(format!("Path traversal rejected: {raw}")),
        }
    }
    if out.as_os_str().is_empty() {
        return Err("Vault path resolved empty".to_string());
    }
    Ok(out)
}

fn resolve_inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel_buf = validate_rel_path(rel)?;
    Ok(root.join(rel_buf))
}

fn write_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    let tmp_name = format!(
        "{}.tmp-{}",
        target.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
        Uuid::new_v4()
    );
    let tmp_path = target.with_file_name(tmp_name);
    {
        let mut f = File::create(&tmp_path).map_err(|e| format!("create tmp failed: {e}"))?;
        f.write_all(bytes).map_err(|e| format!("write failed: {e}"))?;
        f.sync_all().map_err(|e| format!("fsync failed: {e}"))?;
    }
    fs::rename(&tmp_path, target).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("atomic rename failed: {e}")
    })
}

fn collect_files(root: &Path, current: &Path, out: &mut Vec<String>) -> Result<(), String> {
    if !current.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(current).map_err(|e| format!("read_dir failed: {e}"))? {
        let entry = entry.map_err(|e| format!("dir entry error: {e}"))?;
        let path = entry.path();
        if path.is_dir() {
            collect_files(root, &path, out)?;
        } else if path.is_file() {
            if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
                if name.contains(".tmp-") {
                    continue;
                }
            }
            if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    Ok(())
}

fn trust_store_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("app_local_data_dir failed: {e}"))?
        .join("HealthLedgerTrust");
    fs::create_dir_all(&dir).map_err(|e| format!("create trust dir failed: {e}"))?;
    Ok(dir)
}

#[tauri::command]
fn vault_read_file(vault_root: String, rel_path: String) -> Result<Option<Vec<u8>>, String> {
    let target = resolve_inside(Path::new(&vault_root), &rel_path)?;
    if !target.exists() {
        return Ok(None);
    }
    fs::read(&target)
        .map(Some)
        .map_err(|e| format!("vault_read_file failed: {e}"))
}

#[tauri::command]
fn vault_write_file_atomic(vault_root: String, rel_path: String, bytes: Vec<u8>) -> Result<(), String> {
    let target = resolve_inside(Path::new(&vault_root), &rel_path)?;
    write_atomic(&target, &bytes)
}

#[tauri::command]
fn vault_move_file(vault_root: String, from_rel_path: String, to_rel_path: String) -> Result<(), String> {
    let src = resolve_inside(Path::new(&vault_root), &from_rel_path)?;
    if !src.exists() {
        return Ok(());
    }
    let dst = resolve_inside(Path::new(&vault_root), &to_rel_path)?;
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    fs::rename(&src, &dst).map_err(|e| format!("vault_move_file failed: {e}"))
}

#[tauri::command]
fn vault_delete_file(vault_root: String, rel_path: String) -> Result<(), String> {
    let target = resolve_inside(Path::new(&vault_root), &rel_path)?;
    if target.exists() {
        fs::remove_file(&target).map_err(|e| format!("vault_delete_file failed: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn vault_list_files(vault_root: String, prefix: Option<String>) -> Result<Vec<String>, String> {
    let root = Path::new(&vault_root);
    let start = match prefix {
        Some(ref p) if !p.is_empty() => resolve_inside(root, p)?,
        _ => root.to_path_buf(),
    };
    let mut out = Vec::new();
    if start.is_file() {
        if let Ok(rel) = start.strip_prefix(root) {
            out.push(rel.to_string_lossy().replace('\\', "/"));
        }
    } else {
        collect_files(root, &start, &mut out)?;
    }
    out.sort();
    Ok(out)
}

#[tauri::command]
fn trust_read_file(app: tauri::AppHandle, rel_path: String) -> Result<Option<String>, String> {
    let root = trust_store_root(&app)?;
    let target = resolve_inside(&root, &rel_path)?;
    if !target.exists() {
        return Ok(None);
    }
    fs::read_to_string(&target)
        .map(Some)
        .map_err(|e| format!("trust_read_file failed: {e}"))
}

#[tauri::command]
fn trust_write_file_atomic(app: tauri::AppHandle, rel_path: String, content: String) -> Result<(), String> {
    let root = trust_store_root(&app)?;
    let target = resolve_inside(&root, &rel_path)?;
    write_atomic(&target, content.as_bytes())
}

#[tauri::command]
fn trust_delete_file(app: tauri::AppHandle, rel_path: String) -> Result<(), String> {
    let root = trust_store_root(&app)?;
    let target = resolve_inside(&root, &rel_path)?;
    if target.exists() {
        fs::remove_file(&target).map_err(|e| format!("trust_delete_file failed: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn dialog_pick_directory(state: State<ApprovedPaths>, title: Option<String>) -> Result<Option<String>, String> {
    let mut dlg = rfd::FileDialog::new();
    if let Some(t) = title {
        dlg = dlg.set_title(t);
    }
    let picked = dlg.pick_folder();
    if let Some(ref p) = picked {
        approve_path(&state, p);
    }
    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
fn dialog_pick_open_file(
    state: State<ApprovedPaths>,
    title: Option<String>,
    filter_name: Option<String>,
    extensions: Vec<String>,
) -> Result<Option<String>, String> {
    let mut dlg = rfd::FileDialog::new();
    if let Some(t) = title {
        dlg = dlg.set_title(t);
    }
    if !extensions.is_empty() {
        let refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        dlg = dlg.add_filter(filter_name.unwrap_or_else(|| "Files".to_string()), &refs);
    }
    let picked = dlg.pick_file();
    if let Some(ref p) = picked {
        approve_path(&state, p);
    }
    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
fn dialog_pick_open_files(
    state: State<ApprovedPaths>,
    title: Option<String>,
    filter_name: Option<String>,
    extensions: Vec<String>,
) -> Result<Vec<String>, String> {
    let mut dlg = rfd::FileDialog::new();
    if let Some(t) = title {
        dlg = dlg.set_title(t);
    }
    if !extensions.is_empty() {
        let refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        dlg = dlg.add_filter(filter_name.unwrap_or_else(|| "Files".to_string()), &refs);
    }
    let picked = dlg.pick_files().unwrap_or_default();
    let mut out = Vec::with_capacity(picked.len());
    for p in picked {
        approve_path(&state, &p);
        out.push(p.to_string_lossy().into_owned());
    }
    Ok(out)
}

#[tauri::command]
fn dialog_pick_save_file(
    state: State<ApprovedPaths>,
    title: Option<String>,
    default_name: String,
    extensions: Vec<String>,
) -> Result<Option<String>, String> {
    let mut dlg = rfd::FileDialog::new().set_file_name(default_name);
    if let Some(t) = title {
        dlg = dlg.set_title(t);
    }
    if !extensions.is_empty() {
        let refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        dlg = dlg.add_filter("Backup Archive", &refs);
    }
    let picked = dlg.save_file();
    if let Some(ref p) = picked {
        approve_path(&state, p);
    }
    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
fn host_read_approved_file(state: State<ApprovedPaths>, file_path: String) -> Result<Vec<u8>, String> {
    let norm = ensure_approved(&state, Path::new(&file_path))?;
    fs::read(&norm).map_err(|e| format!("host_read_approved_file failed: {e}"))
}

#[tauri::command]
fn host_write_approved_file(state: State<ApprovedPaths>, file_path: String, bytes: Vec<u8>) -> Result<(), String> {
    let norm = ensure_approved(&state, Path::new(&file_path))?;
    write_atomic(&norm, &bytes)
}

#[tauri::command]
fn watch_folder_check_cloud_path(folder_path: String) -> CloudPathCheck {
    let provider = detect_cloud_provider(&folder_path);
    CloudPathCheck {
        is_cloud_synced: provider.is_some(),
        provider,
    }
}

#[tauri::command]
fn watch_folder_list_files(state: State<ApprovedPaths>, folder_path: String) -> Result<Vec<WatchFolderFileEntry>, String> {
    let folder = ensure_approved(&state, Path::new(&folder_path))?;
    let mut out = Vec::new();
    for entry in fs::read_dir(&folder).map_err(|e| format!("read_dir failed: {e}"))? {
        let entry = entry.map_err(|e| format!("dir entry error: {e}"))?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if !ALLOWED_WATCH_EXTENSIONS.contains(&ext.as_str()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.contains(".tmp-") {
            continue;
        }
        let meta = fs::metadata(&path).map_err(|e| format!("metadata failed: {e}"))?;
        out.push(WatchFolderFileEntry {
            file_name: name,
            byte_size: meta.len(),
        });
    }
    out.sort_by(|a, b| a.file_name.cmp(&b.file_name));
    Ok(out)
}

#[tauri::command]
fn watch_folder_read_file(state: State<ApprovedPaths>, folder_path: String, file_name: String) -> Result<Vec<u8>, String> {
    let folder = ensure_approved(&state, Path::new(&folder_path))?;
    let target = resolve_inside(&folder, &file_name)?;
    fs::read(&target).map_err(|e| format!("watch_folder_read_file failed: {e}"))
}

#[tauri::command]
fn watch_folder_complete_file(
    state: State<ApprovedPaths>,
    folder_path: String,
    file_name: String,
    action: String,
) -> Result<(), String> {
    let folder = ensure_approved(&state, Path::new(&folder_path))?;
    let src = resolve_inside(&folder, &file_name)?;
    if !src.exists() {
        return Ok(());
    }
    match action.as_str() {
        "delete" => fs::remove_file(&src).map_err(|e| format!("delete failed: {e}")),
        "archive" => {
            let imported_dir = folder.join("imported");
            fs::create_dir_all(&imported_dir).map_err(|e| format!("mkdir failed: {e}"))?;
            let ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let safe_name = src.file_name().and_then(|s| s.to_str()).unwrap_or("file");
            let dst = imported_dir.join(format!("{ts}_{safe_name}"));
            fs::rename(&src, &dst).map_err(|e| format!("archive rename failed: {e}"))
        }
        other => Err(format!("Unsupported watch folder action: {other}")),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(ApprovedPaths::default())
        .invoke_handler(tauri::generate_handler![
            vault_read_file,
            vault_write_file_atomic,
            vault_move_file,
            vault_delete_file,
            vault_list_files,
            trust_read_file,
            trust_write_file_atomic,
            trust_delete_file,
            dialog_pick_directory,
            dialog_pick_open_file,
            dialog_pick_open_files,
            dialog_pick_save_file,
            host_read_approved_file,
            host_write_approved_file,
            ocr::ocr_recognize_image,
            watch_folder_check_cloud_path,
            watch_folder_list_files,
            watch_folder_read_file,
            watch_folder_complete_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running HealthLedger Vault desktop host");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_path_traversal_and_drive_paths() {
        assert!(validate_rel_path("../secret.txt").is_err());
        assert!(validate_rel_path("a/../../b").is_err());
        assert!(validate_rel_path("/etc/passwd").is_err());
        assert!(validate_rel_path("C:\\Windows\\win.ini").is_err());
        assert!(validate_rel_path("blobs/ab/file.enc").is_ok());
    }

    #[test]
    fn detects_cloud_synced_watch_folders() {
        assert_eq!(
            detect_cloud_provider("C:\\Users\\alice\\OneDrive\\Shortcuts").as_deref(),
            Some("OneDrive")
        );
        assert_eq!(
            detect_cloud_provider("C:\\Users\\alice\\Dropbox\\Bills").as_deref(),
            Some("Dropbox")
        );
        assert_eq!(
            detect_cloud_provider("G:\\My Drive\\Inbox").as_deref(),
            Some("Google Drive")
        );
        assert_eq!(detect_cloud_provider("C:\\LocalDrop\\Bills"), None);
    }
}
