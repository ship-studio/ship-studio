//! # Folder Management Commands
//!
//! Commands for organizing projects into folders on the dashboard.

use crate::errors::CommandError;
use crate::types::{Folder, FolderConfig, FolderInfo, FOLDER_CONFIG_SCHEMA_VERSION};
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};

const FOLDER_DESCRIPTION_MAX_LENGTH: usize = 56;
const FOLDER_ICON_KEYS: &[&str] = &[
    "branch", "code", "globe", "grid", "home", "image", "layers", "pin", "settings", "terminal",
];
const FOLDER_COLOR_KEYS: &[&str] = &[
    "blue", "green", "amber", "red", "purple", "pink", "teal", "orange", "cyan",
];

/// Optional metadata supplied when creating or renaming a folder.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderDetails {
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    description: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    icon: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    color: Option<Option<String>>,
}

fn deserialize_nullable_string<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

impl FolderDetails {
    fn validate_and_trim(&mut self) -> Result<(), CommandError> {
        if let Some(Some(description)) = &mut self.description {
            *description = description.trim().to_string();
            if description.chars().count() > FOLDER_DESCRIPTION_MAX_LENGTH {
                return Err(format!(
                    "Folder description cannot exceed {FOLDER_DESCRIPTION_MAX_LENGTH} characters"
                )
                .into());
            }
        }
        validate_folder_key("icon", self.icon.as_ref(), FOLDER_ICON_KEYS)?;
        validate_folder_key("color", self.color.as_ref(), FOLDER_COLOR_KEYS)?;
        Ok(())
    }

    fn apply_to(self, folder: &mut Folder) {
        if let Some(description) = self.description {
            folder.description = description;
        }
        if let Some(icon) = self.icon {
            folder.icon = icon;
        }
        if let Some(color) = self.color {
            folder.color = color;
        }
    }
}

fn validate_folder_key(
    field: &str,
    value: Option<&Option<String>>,
    allowed_keys: &[&str],
) -> Result<(), CommandError> {
    if let Some(Some(key)) = value {
        if !allowed_keys.contains(&key.as_str()) {
            return Err(format!("Invalid folder {field} key: {key}").into());
        }
    }
    Ok(())
}

fn apply_folder_update(folder: &mut Folder, name: Option<String>, details: Option<FolderDetails>) {
    if let Some(name) = name {
        folder.name = name.trim().to_string();
    }
    if let Some(details) = details {
        details.apply_to(folder);
    }
    folder.updated_at = now_ms();
}

// ============ Helper Functions ============

/// Get the path to the global folders config file
fn get_folders_config_path() -> Result<PathBuf, String> {
    #[cfg(test)]
    if let Some(path) = FOLDER_CONFIG_PATH_OVERRIDE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone()
    {
        return Ok(path);
    }

    let home = dirs::home_dir().ok_or("Could not find home directory")?;
    Ok(home
        .join("ShipStudio")
        .join(".shipstudio")
        .join("folders.json"))
}

#[cfg(test)]
pub(crate) static FOLDER_CONFIG_PATH_OVERRIDE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

/// Serialize every folder-config read/modify/write sequence across Tauri windows.
static FOLDER_CONFIG_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lock_folder_config() -> MutexGuard<'static, ()> {
    FOLDER_CONFIG_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Resolve path aliases to one stable folder membership without rewriting the
/// saved config. Return canonical paths so the dashboard scan and folder
/// filtering use the same identity. The first occurrence in config order owns
/// a canonical project.
fn effective_folder_project_paths(folders: &[Folder]) -> Vec<Vec<String>> {
    let mut seen = std::collections::HashSet::new();
    folders
        .iter()
        .map(|folder| {
            folder
                .project_paths
                .iter()
                .filter_map(|path| {
                    let canonical =
                        dunce::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
                    if seen.insert(canonical.clone()) {
                        Some(canonical.to_string_lossy().into_owned())
                    } else {
                        None
                    }
                })
                .collect()
        })
        .collect()
}

fn remove_project_aliases(folders: &mut [Folder], project_path: &str) {
    let canonical =
        dunce::canonicalize(project_path).unwrap_or_else(|_| PathBuf::from(project_path));
    for folder in folders {
        folder.project_paths.retain(|path| {
            dunce::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path)) != canonical
        });
    }
}

/// Replace live aliases for one project with its canonical path before a
/// directory move makes those aliases unresolvable. Returns whether the saved
/// folder membership changed.
fn canonicalize_project_path_aliases(folders: &mut [Folder], canonical: &PathBuf) -> bool {
    let canonical_string = canonical.to_string_lossy().into_owned();
    let mut changed = false;
    for folder in folders {
        let mut folder_changed = false;
        for path in &mut folder.project_paths {
            if dunce::canonicalize(&*path).is_ok_and(|resolved| resolved == *canonical)
                && *path != canonical_string
            {
                *path = canonical_string.clone();
                folder_changed = true;
                changed = true;
            }
        }
        if folder_changed {
            folder.updated_at = now_ms();
        }
    }
    changed
}

fn rekey_project_paths(folders: &mut [Folder], old_path: &str, new_path: &str) -> bool {
    let mut changed = false;
    for folder in folders {
        for path in &mut folder.project_paths {
            if path == old_path {
                *path = new_path.to_string();
                folder.updated_at = now_ms();
                changed = true;
            }
        }
    }
    changed
}

/// A folder id that isn't in folders.json — typically a stale UI list after
/// the folder was deleted from another window. Names the operation and the id:
/// a bare "Folder not found" from four call sites collapsed every report onto
/// one undiagnosable message (issue #1126).
fn folder_not_found(operation: &str, folder_id: &str) -> CommandError {
    format!("Folder not found ({operation}): {folder_id}").into()
}

/// Check that a folder can be placed under `parent_id` without creating a cycle.
fn validate_folder_parent(
    folders: &[Folder],
    folder_id: Option<&str>,
    parent_id: Option<&str>,
) -> Result<(), CommandError> {
    let Some(parent_id) = parent_id else {
        return Ok(());
    };

    let mut ancestor_id = Some(parent_id);
    let mut visited = std::collections::HashSet::new();
    while let Some(current_id) = ancestor_id {
        if Some(current_id) == folder_id {
            return Err("A folder cannot be moved into itself or one of its descendants".into());
        }
        if !visited.insert(current_id) {
            return Err("Folder hierarchy contains a cycle".into());
        }
        let current = folders
            .iter()
            .find(|folder| folder.id == current_id)
            .ok_or_else(|| folder_not_found("set parent", current_id))?;
        ancestor_id = current.parent_id.as_deref();
    }

    Ok(())
}

/// Move direct children of a deleted folder to its parent.
fn promote_child_folders(
    folders: &mut [Folder],
    deleted_folder_id: &str,
    parent_id: Option<&str>,
    updated_at: u64,
) {
    for child in folders {
        if child.parent_id.as_deref() == Some(deleted_folder_id) {
            child.parent_id = parent_id.map(str::to_string);
            child.updated_at = updated_at;
        }
    }
}

/// Load the folder config from disk
fn load_folder_config() -> Result<FolderConfig, String> {
    let config_path = get_folders_config_path()?;

    if !config_path.exists() {
        return Ok(FolderConfig {
            schema_version: FOLDER_CONFIG_SCHEMA_VERSION,
            folders: Vec::new(),
        });
    }

    let contents = std::fs::read_to_string(&config_path)
        .map_err(|e| format!("Failed to read folders config: {e}"))?;

    serde_json::from_str(&contents).map_err(|e| format!("Failed to parse folders config: {e}"))
}

/// Read saved project membership for the blocking dashboard scan.
pub(crate) fn read_filed_project_paths() -> Result<Vec<String>, CommandError> {
    let _guard = lock_folder_config();
    let config = load_folder_config()?;
    Ok(effective_folder_project_paths(&config.folders)
        .into_iter()
        .flatten()
        .collect())
}

/// Save the folder config to disk
fn save_folder_config(config: &FolderConfig) -> Result<(), String> {
    let config_path = get_folders_config_path()?;

    // Ensure parent directory exists
    if let Some(parent) = config_path.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create .shipstudio directory: {e}"))?;
        }
    }

    let contents = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("Failed to serialize folders config: {e}"))?;

    std::fs::write(&config_path, &contents)
        .map_err(|e| format!("Failed to write folders config: {e}"))?;

    // Older builds silently discard hierarchy and appearance fields. Keep a
    // recovery copy only once the config contains those newer fields, leaving
    // legacy-only installs unchanged. The backup is refreshed after each save
    // so it contains the latest names and project membership too.
    let has_extended_data = config.folders.iter().any(|folder| {
        folder.parent_id.is_some()
            || folder.description.is_some()
            || folder.icon.is_some()
            || folder.color.is_some()
    });
    if has_extended_data {
        let backup_path = config_path.with_extension("json.backup");
        if let Err(error) = std::fs::write(&backup_path, &contents) {
            tracing::warn!(path = %backup_path.display(), %error, "Failed to refresh folder config backup");
        }
    }

    Ok(())
}

/// Resolve saved folder aliases while their symlinks still exist, before a
/// project directory is moved or renamed. If the move later fails, membership
/// still points to the unchanged canonical project path.
pub fn prepare_project_path_for_rename(project_path: &str) -> Result<(), CommandError> {
    let canonical = dunce::canonicalize(project_path)
        .map_err(|error| format!("Failed to resolve project path before rename: {error}"))?;
    let _guard = lock_folder_config();
    let mut config = load_folder_config()?;
    if canonicalize_project_path_aliases(&mut config.folders, &canonical) {
        save_folder_config(&config)?;
    }
    Ok(())
}

/// Rekey a project's path from `old_path` to `new_path` across all folders
/// after a folder rename, preserving folder membership. No-op (and no write)
/// if the project isn't filed in any folder. Not a Tauri command — called
/// internally by `rename_project`.
pub fn rename_project_path(old_path: &str, new_path: &str) -> Result<(), CommandError> {
    let _guard = lock_folder_config();
    let mut config = load_folder_config()?;
    if rekey_project_paths(&mut config.folders, old_path, new_path) {
        save_folder_config(&config)?;
    }
    Ok(())
}

/// Get current timestamp in milliseconds
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Generate a UUID v4
fn generate_uuid() -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    use std::time::{SystemTime, UNIX_EPOCH};

    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();

    let mut hasher = DefaultHasher::new();
    timestamp.hash(&mut hasher);
    std::process::id().hash(&mut hasher);
    let random = hasher.finish();

    format!(
        "{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}",
        (timestamp & 0xFFFFFFFF) as u32,
        ((timestamp >> 32) & 0xFFFF) as u16,
        (random & 0xFFF) as u16,
        (((random >> 12) & 0x3FFF) | 0x8000) as u16,
        (random >> 26) & 0xFFFFFFFFFFFF
    )
}

/// Load a project thumbnail as base64
fn load_thumbnail_base64(project_path: &str) -> Option<String> {
    let thumbnail_path = std::path::Path::new(project_path)
        .join(".shipstudio")
        .join("thumbnail.png");

    if !thumbnail_path.exists() {
        return None;
    }

    let bytes = std::fs::read(&thumbnail_path).ok()?;
    if bytes.is_empty() {
        return None;
    }
    use base64::{engine::general_purpose::STANDARD, Engine};
    let b64 = STANDARD.encode(&bytes);
    Some(format!("data:image/png;base64,{b64}"))
}

// ============ Tauri Commands ============

/// List all folders with preview information
#[tauri::command]
#[tracing::instrument]
pub async fn list_folders() -> Result<Vec<FolderInfo>, CommandError> {
    let config = load_folder_config()?;

    let mut folder_infos = Vec::new();

    let effective_paths = effective_folder_project_paths(&config.folders);
    for (folder, project_paths) in config.folders.into_iter().zip(effective_paths) {
        // Load up to 4 thumbnails for preview
        let preview_thumbnails: Vec<Option<String>> = project_paths
            .iter()
            .filter_map(|path| load_thumbnail_base64(path))
            .take(4)
            .map(Some)
            .collect();

        folder_infos.push(FolderInfo {
            id: folder.id,
            name: folder.name,
            parent_id: folder.parent_id,
            description: folder.description,
            icon: folder.icon,
            color: folder.color,
            project_count: project_paths.len() as u32,
            preview_thumbnails,
            updated_at: folder.updated_at,
        });
    }

    // Sort by updated_at descending (most recently updated first)
    folder_infos.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

    Ok(folder_infos)
}

/// Create a new folder
#[tauri::command]
#[tracing::instrument(skip(name, details), fields(name = %name, parent_id = ?parent_id))]
pub async fn create_folder(
    name: String,
    parent_id: Option<String>,
    mut details: Option<FolderDetails>,
) -> Result<Folder, CommandError> {
    if name.trim().is_empty() {
        return Err(("Folder name cannot be empty".to_string()).into());
    }

    let _guard = lock_folder_config();
    let mut config = load_folder_config()?;
    validate_folder_parent(&config.folders, None, parent_id.as_deref())?;
    if let Some(details) = &mut details {
        details.validate_and_trim()?;
    }

    let now = now_ms();
    let mut folder = Folder {
        id: generate_uuid(),
        name: name.trim().to_string(),
        parent_id,
        description: None,
        icon: None,
        color: None,
        project_paths: Vec::new(),
        created_at: now,
        updated_at: now,
    };
    if let Some(details) = details {
        details.apply_to(&mut folder);
    }

    config.folders.push(folder.clone());
    save_folder_config(&config)?;

    Ok(folder)
}

/// Rename an existing folder
#[tauri::command]
#[tracing::instrument(skip(folder_id, name, details), fields(folder_id = %folder_id, name = ?name))]
pub async fn rename_folder(
    folder_id: String,
    name: Option<String>,
    mut details: Option<FolderDetails>,
) -> Result<(), CommandError> {
    if name.as_ref().is_some_and(|name| name.trim().is_empty()) {
        return Err("Folder name cannot be empty".into());
    }
    if name.is_none() && details.is_none() {
        return Err("Folder update requires a name or details".into());
    }

    let _guard = lock_folder_config();
    let mut config = load_folder_config()?;
    if let Some(details) = &mut details {
        details.validate_and_trim()?;
    }

    let folder = config
        .folders
        .iter_mut()
        .find(|f| f.id == folder_id)
        .ok_or_else(|| folder_not_found("rename", &folder_id))?;

    apply_folder_update(folder, name, details);

    save_folder_config(&config)?;

    Ok(())
}

/// Delete a folder (projects become unfiled)
#[tauri::command]
#[tracing::instrument(skip(folder_id), fields(folder_id = %folder_id))]
pub async fn delete_folder(folder_id: String) -> Result<(), CommandError> {
    let _guard = lock_folder_config();
    let mut config = load_folder_config()?;

    let parent_id = config
        .folders
        .iter()
        .find(|folder| folder.id == folder_id)
        .map(|folder| folder.parent_id.clone())
        .ok_or_else(|| folder_not_found("delete", &folder_id))?;
    config.folders.retain(|folder| folder.id != folder_id);

    promote_child_folders(
        &mut config.folders,
        &folder_id,
        parent_id.as_deref(),
        now_ms(),
    );

    save_folder_config(&config)?;

    Ok(())
}

/// Move a folder under another folder, or to the dashboard root.
#[tauri::command]
#[tracing::instrument(skip(folder_id, parent_id), fields(folder_id = %folder_id, parent_id = ?parent_id))]
pub async fn move_folder(folder_id: String, parent_id: Option<String>) -> Result<(), CommandError> {
    let _guard = lock_folder_config();
    let mut config = load_folder_config()?;
    validate_folder_parent(&config.folders, Some(&folder_id), parent_id.as_deref())?;

    let folder = config
        .folders
        .iter_mut()
        .find(|folder| folder.id == folder_id)
        .ok_or_else(|| folder_not_found("move", &folder_id))?;
    folder.parent_id = parent_id;
    folder.updated_at = now_ms();
    save_folder_config(&config)?;

    Ok(())
}

/// Move a project to a folder (or remove from all folders if folder_id is None)
#[tauri::command]
#[tracing::instrument(skip_all, fields(project = %project_path))]
pub async fn move_project_to_folder(
    project_path: String,
    folder_id: Option<String>,
) -> Result<(), CommandError> {
    let _guard = lock_folder_config();
    let mut config = load_folder_config()?;

    // Remove every saved alias for this project before assigning its new
    // membership. This also makes a move to root clear conflicting aliases.
    remove_project_aliases(&mut config.folders, &project_path);

    // If a folder_id is provided, add the project to that folder
    if let Some(id) = folder_id {
        let folder = config
            .folders
            .iter_mut()
            .find(|f| f.id == id)
            .ok_or_else(|| folder_not_found("move project", &id))?;

        folder.project_paths.push(project_path);
        folder.updated_at = now_ms();
    }

    save_folder_config(&config)?;

    Ok(())
}

/// Get all project paths that are in folders (used to filter unfiled projects)
#[tauri::command]
#[tracing::instrument]
pub async fn get_filed_project_paths() -> Result<Vec<String>, CommandError> {
    read_filed_project_paths()
}

/// Get projects in a specific folder
#[tauri::command]
#[tracing::instrument(skip(folder_id), fields(folder_id = %folder_id))]
pub async fn get_folder_projects(folder_id: String) -> Result<Vec<String>, CommandError> {
    let config = load_folder_config()?;

    let index = config
        .folders
        .iter()
        .position(|folder| folder.id == folder_id)
        .ok_or_else(|| folder_not_found("list projects", &folder_id))?;

    let effective_paths = effective_folder_project_paths(&config.folders);
    Ok(effective_paths[index].clone())
}

/// Get folder details by ID
#[tauri::command]
#[tracing::instrument(skip(folder_id), fields(folder_id = %folder_id))]
pub async fn get_folder(folder_id: String) -> Result<Option<Folder>, CommandError> {
    let config = load_folder_config()?;

    Ok(config.folders.into_iter().find(|f| f.id == folder_id))
}

#[cfg(test)]
mod tests {
    use super::{
        apply_folder_update, canonicalize_project_path_aliases, effective_folder_project_paths,
        folder_not_found, promote_child_folders, rekey_project_paths, remove_project_aliases,
        validate_folder_parent, FolderDetails,
    };
    use crate::types::Folder;

    fn folder(id: &str, parent_id: Option<&str>) -> Folder {
        Folder {
            id: id.into(),
            name: id.into(),
            parent_id: parent_id.map(str::to_string),
            description: None,
            icon: None,
            color: None,
            project_paths: Vec::new(),
            created_at: 0,
            updated_at: 0,
        }
    }

    // Issue #1126: four call sites all said a bare "Folder not found".
    #[test]
    fn folder_not_found_names_the_operation_and_id() {
        assert_eq!(
            folder_not_found("rename", "f-123").to_string(),
            "Folder not found (rename): f-123"
        );
        assert_ne!(
            folder_not_found("delete", "f-123").to_string(),
            folder_not_found("list projects", "f-123").to_string()
        );
    }

    #[test]
    fn folder_parent_validation_allows_root_and_existing_parent() {
        let folders = vec![folder("parent", None), folder("child", Some("parent"))];
        assert!(validate_folder_parent(&folders, Some("child"), None).is_ok());
        assert!(validate_folder_parent(&folders, None, Some("parent")).is_ok());
    }

    #[test]
    fn folder_parent_validation_rejects_missing_parent_and_cycles() {
        let folders = vec![folder("root", None), folder("child", Some("root"))];
        assert!(validate_folder_parent(&folders, None, Some("missing")).is_err());
        assert!(validate_folder_parent(&folders, Some("root"), Some("root")).is_err());
        assert!(validate_folder_parent(&folders, Some("root"), Some("child")).is_err());
    }

    #[test]
    fn deleting_folder_promotes_children_to_its_parent() {
        let mut folders = vec![
            folder("sibling", Some("parent")),
            folder("child", Some("deleted")),
        ];
        promote_child_folders(&mut folders, "deleted", Some("parent"), 42);
        assert_eq!(folders[0].parent_id.as_deref(), Some("parent"));
        assert_eq!(folders[1].parent_id.as_deref(), Some("parent"));
        assert_eq!(folders[1].updated_at, 42);
    }

    #[cfg(unix)]
    #[test]
    fn canonical_aliases_have_one_stable_membership_and_moves_clear_them_all() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let project = tmp.path().join("project");
        std::fs::create_dir(&project).expect("project");
        let alias = tmp.path().join("alias");
        std::os::unix::fs::symlink(&project, &alias).expect("alias");

        let mut first = folder("first", None);
        first
            .project_paths
            .push(alias.to_string_lossy().into_owned());
        let mut second = folder("second", None);
        second
            .project_paths
            .push(project.to_string_lossy().into_owned());
        let mut folders = vec![first, second];

        let effective = effective_folder_project_paths(&folders);
        assert_eq!(
            effective[0],
            vec![dunce::canonicalize(&project)
                .expect("canonical project")
                .to_string_lossy()
                .into_owned()]
        );
        assert!(effective[1].is_empty());
        assert_eq!(
            folders[1].project_paths.len(),
            1,
            "saved config is preserved"
        );

        remove_project_aliases(&mut folders, &project.to_string_lossy());
        assert!(folders.iter().all(|folder| folder.project_paths.is_empty()));
    }

    #[cfg(unix)]
    #[test]
    fn rename_resolves_folder_alias_before_rekeying_membership() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let project = tmp.path().join("project");
        std::fs::create_dir(&project).expect("project");
        let alias = tmp.path().join("alias");
        std::os::unix::fs::symlink(&project, &alias).expect("alias");
        let canonical = dunce::canonicalize(&project).expect("canonical project");
        let mut folder = folder("work", None);
        folder
            .project_paths
            .push(alias.to_string_lossy().into_owned());
        let mut folders = vec![folder];

        assert!(canonicalize_project_path_aliases(&mut folders, &canonical));
        assert_eq!(
            folders[0].project_paths,
            vec![canonical.to_string_lossy().into_owned()]
        );

        let new_path = tmp.path().join("renamed").to_string_lossy().into_owned();
        assert!(rekey_project_paths(
            &mut folders,
            &canonical.to_string_lossy(),
            &new_path
        ));
        assert_eq!(folders[0].project_paths, vec![new_path]);
    }

    #[test]
    fn folder_parent_defaults_to_root_when_loading_legacy_config() {
        let legacy =
            r#"{"id":"legacy","name":"Legacy","project_paths":[],"created_at":1,"updated_at":2}"#;
        let parsed: Folder = serde_json::from_str(legacy).expect("legacy folder config parses");
        assert_eq!(parsed.parent_id, None);
    }

    #[test]
    fn folder_details_distinguish_omitted_fields_from_explicit_nulls() {
        let omitted: FolderDetails = serde_json::from_str("{}").expect("details parse");
        let cleared: FolderDetails =
            serde_json::from_str(r#"{"description":null,"icon":null,"color":null}"#)
                .expect("nullable details parse");

        assert!(omitted.description.is_none());
        assert!(cleared.description.as_ref().is_some_and(Option::is_none));
        assert!(cleared.icon.as_ref().is_some_and(Option::is_none));
        assert!(cleared.color.as_ref().is_some_and(Option::is_none));
    }

    #[test]
    fn details_only_folder_update_keeps_the_current_name() {
        let mut folder = folder("f-1", None);
        folder.name = "Renamed in another window".into();
        let details: FolderDetails =
            serde_json::from_str(r#"{"color":"teal"}"#).expect("details parse");

        apply_folder_update(&mut folder, None, Some(details));

        assert_eq!(folder.name, "Renamed in another window");
        assert_eq!(folder.color.as_deref(), Some("teal"));
    }

    #[test]
    fn folder_details_validate_trimmed_unicode_length_and_keys() {
        let mut valid = FolderDetails {
            description: Some(Some(format!(" {} ", "🙂".repeat(56)))),
            icon: Some(Some("terminal".into())),
            color: Some(Some("teal".into())),
        };
        valid.validate_and_trim().expect("valid folder details");
        assert_eq!(
            valid
                .description
                .as_ref()
                .unwrap()
                .as_ref()
                .unwrap()
                .chars()
                .count(),
            56
        );

        let mut too_long = FolderDetails {
            description: Some(Some("🙂".repeat(57))),
            ..FolderDetails::default()
        };
        assert!(too_long.validate_and_trim().is_err());

        let mut invalid_icon = FolderDetails {
            icon: Some(Some("unknown".into())),
            ..FolderDetails::default()
        };
        assert!(invalid_icon.validate_and_trim().is_err());
    }
}
