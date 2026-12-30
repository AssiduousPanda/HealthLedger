use std::fs::{self, File};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use tauri::Manager;
use uuid::Uuid;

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            vault_read_file,
            vault_write_file_atomic,
            vault_move_file,
            vault_delete_file,
            vault_list_files,
            trust_read_file,
            trust_write_file_atomic,
            trust_delete_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running HealthLedger Vault desktop host");
}
