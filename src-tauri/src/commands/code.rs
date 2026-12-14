//! # Code Browser Commands
//!
//! Commands for browsing project files with syntax highlighting support.
//! Provides project file browsing and safe entry operations, respecting .gitignore.

use crate::errors::CommandError;
use crate::utils::{normalize_separators, validate_project_path};
use ignore::WalkBuilder;
use serde::Serialize;
use std::path::{Component, Path, PathBuf};

/// A file or directory entry in the project tree.
#[derive(Debug, Serialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
    pub size: u64,
}

/// Content of a single file with metadata for the viewer.
#[derive(Debug, Serialize)]
pub struct FileContent {
    pub content: String,
    pub is_binary: bool,
    pub is_truncated: bool,
    pub size: u64,
    pub language: String,
}

/// Maximum number of file entries to return.
const MAX_ENTRIES: usize = 10_000;

/// Maximum file size to read (500KB).
const MAX_FILE_SIZE: u64 = 500 * 1024;

/// Directories to always skip, even if not in .gitignore.
pub(crate) const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    ".shipstudio",
    ".next",
    ".vercel",
    "dist",
    "build",
    ".turbo",
    ".cache",
];

/// List all files in a project, respecting .gitignore.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub fn list_project_files(project_path: &str) -> Result<Vec<FileEntry>, CommandError> {
    let project = validate_project_path(project_path)?;

    let mut entries = Vec::new();

    let walker = WalkBuilder::new(&project)
        .hidden(false) // Don't skip dotfiles by default (gitignore handles this)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .max_depth(Some(20))
        // Prune always-skip directories during the walk by their own name.
        // This matters most on Windows and for non-git projects: the `ignore`
        // crate only applies .gitignore when a `.git` dir is present, so without
        // this `node_modules` would be descended into and flood the tree.
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            !SKIP_DIRS.contains(&name.as_ref())
        })
        .build();

    for result in walker {
        if entries.len() >= MAX_ENTRIES {
            break;
        }

        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };

        let path = entry.path();

        // Skip the root directory itself
        if path == project.as_path() {
            continue;
        }

        // Get the relative path
        let relative = match path.strip_prefix(&project) {
            Ok(r) => r,
            Err(_) => continue,
        };

        // Lossy names are not stable identities: a native invalid UTF-8 name
        // can serialize to the same path as a real filename containing U+FFFD.
        // Keep only entries whose full relative path and displayed name are UTF-8.
        let Some((name, relative_path)) = actionable_entry_identity(relative) else {
            continue;
        };

        // Emit forward slash separators on every OS. Windows paths use
        // backslash separators (`src\App.tsx`), but the frontend's tree builder
        // and every path consumer split on `/`. Normalizing here keeps one path
        // shape across platforms; Windows path joins accept `/` on the way back,
        // so reads/saves still resolve. No-op on macOS/Linux.
        let relative_str = normalize_separators(relative_path);

        // Skip entries in always-skipped directories
        if should_skip_path(relative) {
            continue;
        }

        let is_dir = path.is_dir();
        let size = if is_dir {
            0
        } else {
            path.metadata().map(|m| m.len()).unwrap_or(0)
        };

        entries.push(FileEntry {
            name: name.to_string(),
            path: relative_str,
            is_directory: is_dir,
            size,
        });
    }

    Ok(entries)
}

/// Check if a relative path should be skipped based on SKIP_DIRS.
///
/// Matches on individual path components so it behaves identically on Windows
/// (`\` separators) and Unix (`/`). The previous string-based matching on `/`
/// silently failed on Windows and leaked `node_modules` contents into the tree.
fn should_skip_path(relative: &Path) -> bool {
    relative.components().any(|component| match component {
        std::path::Component::Normal(name) => SKIP_DIRS
            .iter()
            .any(|skip| name == std::ffi::OsStr::new(skip)),
        _ => false,
    })
}

/// Return the UTF-8 identity parts needed by the frontend tree. Entries with
/// native names that cannot be represented exactly must not become actionable.
fn actionable_entry_identity(relative: &Path) -> Option<(&str, &str)> {
    Some((relative.file_name()?.to_str()?, relative.to_str()?))
}

/// Map a failed canonicalize of a project-relative file to an error that names
/// the file. A plain NotFound is usually a benign race — the frontend holds a
/// stale reference (open tab, file-tree entry) to a file that a build tool,
/// branch switch, or external editor removed — so it's `Expected` and stays
/// out of telemetry; anything else keeps full context (issue #314).
pub(crate) fn resolve_error(file_path: &str, e: &std::io::Error) -> CommandError {
    if e.kind() == std::io::ErrorKind::NotFound {
        CommandError::expected(format!("File not found: {file_path}"))
    } else {
        CommandError::from(format!("Failed to resolve file '{file_path}': {e}"))
    }
}

/// Read a single file from the project.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub fn read_project_file(project_path: &str, file_path: &str) -> Result<FileContent, CommandError> {
    let project = validate_project_path(project_path)?;

    // Prevent path traversal
    if crate::utils::has_parent_dir_component(file_path) {
        return Err(("Invalid path: path traversal not allowed".to_string()).into());
    }

    let full_path = project.join(file_path);

    // Verify the file is within the project
    let canonical = dunce::canonicalize(&full_path).map_err(|e| resolve_error(file_path, &e))?;
    if !canonical.starts_with(&project) {
        return Err(("Security error: path is outside project directory".to_string()).into());
    }

    if !canonical.is_file() {
        return Err(("Path is not a file".to_string()).into());
    }

    let metadata =
        std::fs::metadata(&canonical).map_err(|e| format!("Failed to read file metadata: {e}"))?;
    let size = metadata.len();

    // Check file size limit
    if size > MAX_FILE_SIZE {
        return Ok(FileContent {
            content: String::new(),
            is_binary: false,
            is_truncated: true,
            size,
            language: infer_language(file_path),
        });
    }

    // Read the file bytes. `classify_fs_error` turns the environment shapes —
    // a Windows access-denied while antivirus/cloud-sync holds the file, a
    // cloud-drive timeout, a permissions problem — into actionable guidance
    // instead of raw (and often localized) OS text (issue #837).
    let bytes = std::fs::read(&canonical)
        .map_err(|e| crate::utils::classify_fs_error("read this file", &canonical, &e))?;

    // Check for binary content (null bytes in first 8KB)
    let check_len = bytes.len().min(8192);
    let is_binary = bytes[..check_len].contains(&0);

    if is_binary {
        return Ok(FileContent {
            content: String::new(),
            is_binary: true,
            is_truncated: false,
            size,
            language: String::new(),
        });
    }

    let content = String::from_utf8_lossy(&bytes).to_string();
    let language = infer_language(file_path);

    Ok(FileContent {
        content,
        is_binary: false,
        is_truncated: false,
        size,
        language,
    })
}

/// Overwrite a single project file with new content.
///
/// Used by the Code tab's inline editor. Only edits files that already exist
/// and live inside the project; refuses path traversal, symlink escapes, and
/// oversized writes (matching the [`MAX_FILE_SIZE`] read limit). Directories
/// and brand-new paths are intentionally out of scope — the editor only saves
/// files it first opened via [`read_project_file`].
#[tauri::command]
// skip_all so the file `content` argument is never captured into the span/logs;
// only the safe path fields are recorded.
#[tracing::instrument(skip_all, fields(project = %project_path, file = %file_path))]
pub fn save_project_file(
    project_path: &str,
    file_path: &str,
    content: &str,
) -> Result<(), CommandError> {
    let project = validate_project_path(project_path)?;

    // Prevent path traversal
    if crate::utils::has_parent_dir_component(file_path) {
        return Err(("Invalid path: path traversal not allowed".to_string()).into());
    }

    let full_path = project.join(file_path);

    // Canonicalize the existing file and verify it stays within the project.
    // The editor only ever saves a file it already opened, so the target must
    // exist — this also resolves symlinks so we can reject escapes.
    let canonical = dunce::canonicalize(&full_path).map_err(|e| resolve_error(file_path, &e))?;
    if !canonical.starts_with(&project) {
        return Err(("Security error: path is outside project directory".to_string()).into());
    }

    if !canonical.is_file() {
        return Err(("Path is not a file".to_string()).into());
    }

    // Keep writes bounded to the same limit the reader enforces.
    if content.len() as u64 > MAX_FILE_SIZE {
        return Err(("File is too large to save".to_string()).into());
    }

    std::fs::write(&canonical, content)
        .map_err(|e| crate::utils::classify_fs_error("save this file", &canonical, &e))?;

    Ok(())
}

/// Validate a user supplied project relative path and refuse metadata paths.
fn safe_entry_path(path: &str, allow_root: bool) -> Result<PathBuf, CommandError> {
    let candidate = Path::new(path);
    if path.is_empty() && allow_root {
        return Ok(PathBuf::new());
    }
    if path.is_empty()
        || candidate.is_absolute()
        || candidate.components().any(|c| {
            !matches!(c, Component::Normal(_))
        })
        || path.contains('\0')
        || (cfg!(windows)
            && candidate.components().any(|c| {
                matches!(c, Component::Normal(name) if name.to_string_lossy().contains(':') || windows_trims_component(name))
            }))
    {
        return Err(CommandError::expected("Invalid project entry path"));
    }
    if candidate.components().any(|component| match component {
        Component::Normal(name) => protected_component(name),
        _ => false,
    }) {
        return Err(CommandError::expected(
            "Project metadata entries cannot be changed",
        ));
    }
    Ok(candidate.to_path_buf())
}

fn safe_entry_name(name: &str) -> Result<&str, CommandError> {
    let path = Path::new(name);
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || (cfg!(windows) && name.contains(':'))
        || (cfg!(windows) && windows_trims_component(std::ffi::OsStr::new(name)))
        || path.components().count() != 1
        || protected_component(std::ffi::OsStr::new(name))
    {
        return Err(CommandError::expected("Invalid project entry name"));
    }
    Ok(name)
}

fn windows_trims_component(name: &std::ffi::OsStr) -> bool {
    let name = name.to_string_lossy();
    name.ends_with('.') || name.ends_with(' ')
}

fn protected_component(name: &std::ffi::OsStr) -> bool {
    name.to_string_lossy().eq_ignore_ascii_case(".git")
        || name.to_string_lossy().eq_ignore_ascii_case(".shipstudio")
}

fn ensure_unprotected_canonical_path(project: &Path, canonical: &Path) -> Result<(), CommandError> {
    let relative = canonical.strip_prefix(project).map_err(|_| {
        CommandError::expected("Security error: project entry is outside the project")
    })?;
    if relative.components().any(|component| match component {
        Component::Normal(name) => protected_component(name),
        _ => false,
    }) {
        return Err(CommandError::expected(
            "Project metadata entries cannot be changed",
        ));
    }
    Ok(())
}

fn checked_parent(project: &Path, relative: &Path) -> Result<PathBuf, CommandError> {
    let parent = relative.parent().unwrap_or_else(|| Path::new(""));
    let full = project.join(parent);
    let canonical =
        dunce::canonicalize(&full).map_err(|e| resolve_error(&parent.to_string_lossy(), &e))?;
    if !canonical.starts_with(project) || !canonical.is_dir() {
        return Err(CommandError::expected(
            "Project entry parent is outside the project or is not a folder",
        ));
    }
    ensure_unprotected_canonical_path(project, &canonical)?;
    Ok(canonical)
}

fn checked_existing(project: &Path, relative: &Path) -> Result<PathBuf, CommandError> {
    let parent = checked_parent(project, relative)?;
    let name = relative
        .file_name()
        .ok_or_else(|| CommandError::expected("Invalid project entry path"))?;
    let target = parent.join(name);
    let metadata = std::fs::symlink_metadata(&target)
        .map_err(|e| resolve_error(&relative.to_string_lossy(), &e))?;
    if metadata.file_type().is_symlink() {
        return Err(CommandError::expected(
            "Symbolic links cannot be changed from the file browser",
        ));
    }
    let canonical =
        dunce::canonicalize(&target).map_err(|e| resolve_error(&relative.to_string_lossy(), &e))?;
    ensure_unprotected_canonical_path(project, &canonical)?;
    Ok(canonical)
}

fn rename_no_replace(source: &Path, destination: &Path) -> Result<(), CommandError> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use rustix::fs::{renameat_with, RenameFlags, CWD};
        renameat_with(CWD, source, CWD, destination, RenameFlags::NOREPLACE).map_err(|error| {
            if error == rustix::io::Errno::EXIST {
                CommandError::expected("An entry with that name already exists")
            } else {
                CommandError::from(std::io::Error::from(error))
            }
        })?;
        Ok(())
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let source_wide: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let destination_wide: Vec<u16> = destination
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        // Without MOVEFILE_REPLACE_EXISTING, MoveFileExW is an atomic no-clobber rename.
        let result = unsafe {
            windows_sys::Win32::Storage::FileSystem::MoveFileExW(
                source_wide.as_ptr(),
                destination_wide.as_ptr(),
                0,
            )
        };
        if result == 0 {
            let error = std::io::Error::last_os_error();
            if matches!(error.raw_os_error(), Some(80 | 183)) {
                return Err(CommandError::expected(
                    "An entry with that name already exists",
                ));
            }
            return Err(error.into());
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (source, destination);
        Err(CommandError::expected(
            "No-clobber rename is unsupported on this platform",
        ))
    }
}

/// Create an empty file or folder beneath a project directory.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub fn create_project_entry(
    project_path: &str,
    directory_path: &str,
    name: &str,
    is_directory: bool,
) -> Result<String, CommandError> {
    let project = validate_project_path(project_path)?;
    let directory = safe_entry_path(directory_path, true)?;
    let name = safe_entry_name(name)?;
    let parent = if directory.as_os_str().is_empty() {
        project.clone()
    } else {
        checked_existing(&project, &directory)?
    };
    if !parent.is_dir() {
        return Err(CommandError::expected("Destination is not a folder"));
    }
    let target = parent.join(name);
    if is_directory {
        std::fs::create_dir(&target).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                CommandError::expected("An entry with that name already exists")
            } else {
                error.into()
            }
        })?;
    } else {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::AlreadyExists {
                    CommandError::expected("An entry with that name already exists")
                } else {
                    error.into()
                }
            })?;
    }
    let relative = if directory.as_os_str().is_empty() {
        PathBuf::from(name)
    } else {
        directory.join(name)
    };
    Ok(normalize_separators(&relative.to_string_lossy()))
}

/// Rename a project file or folder without replacing an existing entry.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub fn rename_project_entry(
    project_path: &str,
    entry_path: &str,
    new_name: &str,
) -> Result<String, CommandError> {
    let project = validate_project_path(project_path)?;
    let relative = safe_entry_path(entry_path, false)?;
    let new_name = safe_entry_name(new_name)?;
    let target = checked_existing(&project, &relative)?;
    let parent = target
        .parent()
        .ok_or_else(|| CommandError::expected("Invalid project entry path"))?;
    let new_path = parent.join(new_name);
    if new_path == target {
        return Ok(normalize_separators(&relative.to_string_lossy()));
    }
    rename_no_replace(&target, &new_path)?;
    let new_relative = relative
        .parent()
        .unwrap_or_else(|| Path::new(""))
        .join(new_name);
    Ok(normalize_separators(&new_relative.to_string_lossy()))
}

/// Move a file or folder into another project folder without replacing an entry.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub fn move_project_entry(
    project_path: &str,
    entry_path: &str,
    directory_path: &str,
) -> Result<String, CommandError> {
    let project = validate_project_path(project_path)?;
    let relative = safe_entry_path(entry_path, false)?;
    let directory_relative = safe_entry_path(directory_path, true)?;
    let source = checked_existing(&project, &relative)?;
    let destination_directory = if directory_relative.as_os_str().is_empty() {
        project.clone()
    } else {
        checked_existing(&project, &directory_relative)?
    };

    if !destination_directory.is_dir() {
        return Err(CommandError::expected("Destination is not a folder"));
    }
    if source == destination_directory
        || (source.is_dir() && destination_directory.starts_with(&source))
    {
        return Err(CommandError::expected(
            "An entry cannot be moved into itself or a descendant",
        ));
    }

    let source_parent = source
        .parent()
        .ok_or_else(|| CommandError::expected("Invalid project entry path"))?;
    if source_parent == destination_directory {
        return Err(CommandError::expected(
            "Entry is already in the destination folder",
        ));
    }

    let name = source
        .file_name()
        .ok_or_else(|| CommandError::expected("Invalid project entry path"))?;
    let destination = destination_directory.join(name);
    rename_no_replace(&source, &destination)?;

    let new_relative = directory_relative.join(name);
    Ok(normalize_separators(&new_relative.to_string_lossy()))
}

/// Create a sibling folder and move the selected entry into it.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub fn wrap_project_entry(
    project_path: &str,
    entry_path: &str,
    folder_name: &str,
) -> Result<String, CommandError> {
    let project = validate_project_path(project_path)?;
    let relative = safe_entry_path(entry_path, false)?;
    let folder_name = safe_entry_name(folder_name)?;
    let source = checked_existing(&project, &relative)?;
    let parent = source
        .parent()
        .ok_or_else(|| CommandError::expected("Invalid project entry path"))?;
    let folder = parent.join(folder_name);

    // create_dir is exclusive. If the rename fails, remove_dir can only remove
    // this newly-created folder if it is still empty; it never removes content.
    std::fs::create_dir(&folder).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            CommandError::expected("An entry with that name already exists")
        } else {
            CommandError::from(error)
        }
    })?;

    let name = source
        .file_name()
        .ok_or_else(|| CommandError::expected("Invalid project entry path"))?;
    let destination = folder.join(name);
    if let Err(error) = rename_no_replace(&source, &destination) {
        let _ = std::fs::remove_dir(&folder);
        return Err(error);
    }

    let new_relative = relative
        .parent()
        .unwrap_or_else(|| Path::new(""))
        .join(folder_name)
        .join(name);
    Ok(normalize_separators(&new_relative.to_string_lossy()))
}

/// Permanently delete a project file or folder.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub fn delete_project_entry(project_path: &str, entry_path: &str) -> Result<(), CommandError> {
    let project = validate_project_path(project_path)?;
    let relative = safe_entry_path(entry_path, false)?;
    let target = checked_existing(&project, &relative)?;
    if target.is_dir() {
        ensure_no_protected_descendants(&target)?;
        std::fs::remove_dir_all(target)?;
    } else {
        std::fs::remove_file(target)?;
    }
    Ok(())
}

/// Refuse recursive deletion if it would remove nested project metadata.
/// `read_dir` does not follow symlinks, and symlink entries are never recursed.
fn ensure_no_protected_descendants(directory: &Path) -> Result<(), CommandError> {
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        if protected_component(&entry.file_name()) {
            return Err(CommandError::expected(
                "Project metadata entries cannot be deleted",
            ));
        }
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            ensure_no_protected_descendants(&entry.path())?;
        }
    }
    Ok(())
}

/// Reveal a selected entry in the platform's file browser.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub fn reveal_project_entry(project_path: &str, entry_path: &str) -> Result<(), CommandError> {
    let project = validate_project_path(project_path)?;
    let relative = safe_entry_path(entry_path, false)?;
    let target = checked_existing(&project, &relative)?;
    tauri_plugin_opener::reveal_item_in_dir(&target)
        .map_err(|e| CommandError::from(format!("Failed to reveal project entry: {e}")))
}

/// Infer the Shiki language identifier from a file path.
///
/// Checks the filename first for well-known extensionless files (Dockerfile, Makefile, etc.),
/// then falls back to extension-based matching.
fn infer_language(file_path: &str) -> String {
    // Check filename for extensionless files
    let filename = Path::new(file_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();

    match filename.as_str() {
        "Dockerfile" | "dockerfile" | "Containerfile" => return "dockerfile".to_string(),
        "Makefile" | "makefile" | "GNUmakefile" => return "makefile".to_string(),
        "Justfile" | "justfile" => return "just".to_string(),
        ".gitignore" | ".gitattributes" | ".dockerignore" | ".editorconfig" => {
            return "ini".to_string()
        }
        ".env" | ".env.local" | ".env.production" | ".env.development" => return "ini".to_string(),
        _ => {}
    }

    let ext = Path::new(file_path)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "js" | "mjs" | "cjs" => "javascript",
        "jsx" => "jsx",
        "ts" | "mts" | "cts" => "typescript",
        "tsx" => "tsx",
        "rs" => "rust",
        "py" => "python",
        "rb" => "ruby",
        "go" => "go",
        "java" => "java",
        "kt" | "kts" => "kotlin",
        "swift" => "swift",
        "c" | "h" => "c",
        "cpp" | "cc" | "cxx" | "hpp" => "cpp",
        "cs" => "csharp",
        "html" | "htm" => "html",
        "css" => "css",
        "scss" => "scss",
        "less" => "less",
        "json" => "json",
        "yaml" | "yml" => "yaml",
        "toml" => "toml",
        "xml" => "xml",
        "md" | "mdx" => "markdown",
        "sql" => "sql",
        "sh" | "bash" | "zsh" => "bash",
        "ps1" => "powershell",
        "dockerfile" => "dockerfile",
        "graphql" | "gql" => "graphql",
        "vue" => "vue",
        "svelte" => "svelte",
        "astro" => "astro",
        "php" => "php",
        "lua" => "lua",
        "r" => "r",
        "dart" => "dart",
        "zig" => "zig",
        "ex" | "exs" => "elixir",
        "erl" => "erlang",
        "clj" | "cljs" => "clojure",
        "hs" => "haskell",
        "scala" => "scala",
        "tf" => "hcl",
        "prisma" => "prisma",
        "env" => "ini",
        "ini" | "cfg" => "ini",
        "log" => "log",
        "txt" => "plaintext",
        _ => "plaintext",
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_fixture(prefix: &str) -> tempfile::TempDir {
        let root = crate::utils::projects_root().expect("projects root");
        std::fs::create_dir_all(&root).expect("create projects root for isolated test fixture");
        tempfile::Builder::new()
            .prefix(prefix)
            .tempdir_in(root)
            .expect("create isolated project fixture")
    }

    #[test]
    fn entry_validation_and_rename_never_clobber_dangling_symlinks() {
        assert!(safe_entry_path(".GIT/config", false).is_err());
        assert!(safe_entry_path(".ShipStudio/state", false).is_err());
        assert!(safe_entry_path("nul\0name", false).is_err());
        assert!(safe_entry_name("nul\0name").is_err());
        #[cfg(windows)]
        {
            assert!(safe_entry_path("folder/file:stream", false).is_err());
            assert!(safe_entry_name("C:drive").is_err());
            assert!(safe_entry_name("folder:stream").is_err());
            assert!(safe_entry_name("report.txt.").is_err());
            assert!(safe_entry_name("folder ").is_err());
            assert!(safe_entry_name(".git.").is_err());
            assert!(safe_entry_path(".git./config", false).is_err());
        }
        #[cfg(not(windows))]
        {
            assert!(safe_entry_path("report:2026.txt", false).is_ok());
            assert!(safe_entry_name("report:2026.txt").is_ok());
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let dir = tempfile::tempdir().unwrap();
            let source = dir.path().join("source.txt");
            let destination = dir.path().join("dangling-link");
            std::fs::write(&source, "source").unwrap();
            symlink(dir.path().join("missing-target"), &destination).unwrap();

            assert!(rename_no_replace(&source, &destination).is_err());
            assert_eq!(std::fs::read_to_string(&source).unwrap(), "source");
            assert!(std::fs::symlink_metadata(&destination).is_ok());
        }
    }

    #[test]
    fn windows_component_names_that_trim_are_detected() {
        assert!(windows_trims_component(std::ffi::OsStr::new("report.txt.")));
        assert!(windows_trims_component(std::ffi::OsStr::new("folder ")));
        assert!(windows_trims_component(std::ffi::OsStr::new(".git.")));
        assert!(!windows_trims_component(std::ffi::OsStr::new("report.txt")));
    }

    #[test]
    fn create_collisions_are_expected_and_delete_preserves_nested_metadata() {
        let fixture = project_fixture("shipstudio-code-safety-test-");
        let dir = fixture.path();
        let project = dir.to_string_lossy().to_string();
        std::fs::write(dir.join("existing.txt"), "existing").unwrap();
        std::fs::create_dir(dir.join("existing-dir")).unwrap();
        let file_collision = create_project_entry(&project, "", "existing.txt", false).unwrap_err();
        let folder_collision =
            create_project_entry(&project, "", "existing-dir", true).unwrap_err();
        assert!(matches!(file_collision, CommandError::Expected { .. }));
        assert!(matches!(folder_collision, CommandError::Expected { .. }));

        let visible = dir.join("visible");
        std::fs::create_dir_all(visible.join("nested/.git")).unwrap();
        std::fs::write(visible.join("nested/.git/config"), "metadata").unwrap();
        let error = delete_project_entry(&project, "visible").unwrap_err();
        assert!(matches!(error, CommandError::Expected { .. }));
        assert!(visible.join("nested/.git/config").exists());
    }

    #[cfg(unix)]
    #[test]
    fn listing_skips_non_utf8_names_but_keeps_literal_replacement_character() {
        use std::os::unix::ffi::OsStringExt;
        let fixture = project_fixture("shipstudio-code-utf8-test-");
        let dir = fixture.path();
        std::fs::write(dir.join("bad-�-name.txt"), "valid").unwrap();

        // macOS filesystems reject invalid UTF-8 names, so exercise the native
        // path representation directly rather than attempting to create one.
        let invalid = PathBuf::from(std::ffi::OsString::from_vec(b"bad-\xff-name.txt".to_vec()));
        assert!(actionable_entry_identity(&invalid).is_none());

        let entries = list_project_files(&dir.to_string_lossy()).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "bad-�-name.txt");
    }

    #[test]
    fn move_and_wrap_project_entries_preserve_sibling_structure() {
        let fixture = project_fixture("shipstudio-code-move-test-");
        let dir = fixture.path();
        let folder = dir.join("folder");
        std::fs::create_dir_all(&folder).unwrap();
        let project = dir.to_string_lossy().to_string();
        std::fs::write(dir.join("note.txt"), "note").unwrap();

        assert_eq!(
            move_project_entry(&project, "note.txt", "folder").unwrap(),
            "folder/note.txt"
        );
        assert!(dir.join("folder/note.txt").is_file());
        assert_eq!(
            wrap_project_entry(&project, "folder/note.txt", "wrapped").unwrap(),
            "folder/wrapped/note.txt"
        );
        assert!(dir.join("folder/wrapped/note.txt").is_file());
        assert!(move_project_entry(&project, "folder/wrapped", "folder").is_err());
    }

    #[test]
    fn move_project_entry_supports_cross_folder_and_project_root_destinations() {
        let fixture = project_fixture("shipstudio-code-cross-folder-move-test-");
        let dir = fixture.path();
        let source = dir.join("source");
        let destination = dir.join("destination");
        let nested = destination.join("nested");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::create_dir_all(&nested).unwrap();
        let project = dir.to_string_lossy().to_string();
        std::fs::write(source.join("note.txt"), "note").unwrap();
        std::fs::write(nested.join("nested.txt"), "nested").unwrap();

        assert_eq!(
            move_project_entry(&project, "source/note.txt", "destination/nested").unwrap(),
            "destination/nested/note.txt"
        );
        assert_eq!(
            move_project_entry(&project, "destination/nested/note.txt", "").unwrap(),
            "note.txt"
        );
        assert!(dir.join("note.txt").is_file());
        assert!(move_project_entry(&project, "destination/nested", "destination/nested").is_err());
        assert!(move_project_entry(&project, "destination", "destination/nested").is_err());
    }

    #[test]
    fn test_infer_language() {
        assert_eq!(infer_language("src/main.rs"), "rust");
        assert_eq!(infer_language("index.tsx"), "tsx");
        assert_eq!(infer_language("package.json"), "json");
        assert_eq!(infer_language("styles.css"), "css");
        assert_eq!(infer_language("README.md"), "markdown");
        assert_eq!(infer_language("Dockerfile"), "dockerfile");
        assert_eq!(infer_language("Makefile"), "makefile");
        assert_eq!(infer_language(".gitignore"), "ini");
        assert_eq!(infer_language("path/to/Justfile"), "just");
        assert_eq!(infer_language("script.sh"), "bash");
        assert_eq!(infer_language("unknown.xyz"), "plaintext");
    }

    #[test]
    fn test_save_project_file_roundtrip() {
        // The path validator only trusts projects under the configured projects
        // root (default ~/ShipStudio), so the fixture must live there.
        let fixture = project_fixture("shipstudio-code-save-test-");
        let dir = fixture.path();
        let project = dir.to_string_lossy().to_string();
        let file = dir.join("note.txt");
        std::fs::write(&file, "original").unwrap();

        // Happy path: existing file is overwritten.
        save_project_file(&project, "note.txt", "updated").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "updated");

        // Path traversal is rejected.
        assert!(save_project_file(&project, "../escape.txt", "x").is_err());

        // Saving a path that doesn't exist yet is rejected (the editor only
        // edits files it first opened).
        assert!(save_project_file(&project, "does-not-exist.txt", "x").is_err());
    }

    #[test]
    fn test_should_skip_path() {
        assert!(should_skip_path(Path::new(".git")));
        assert!(should_skip_path(Path::new(".git/HEAD")));
        assert!(should_skip_path(Path::new("node_modules")));
        assert!(should_skip_path(Path::new("node_modules/react/index.js")));
        assert!(should_skip_path(Path::new(".shipstudio")));
        assert!(should_skip_path(Path::new("src/.shipstudio")));
        assert!(!should_skip_path(Path::new("src/main.rs")));
        assert!(!should_skip_path(Path::new("README.md")));
        assert!(!should_skip_path(Path::new("src/components/GitView.tsx")));
    }

    /// Regression: Windows paths use `\` separators. The old string-based
    /// matcher only checked `/`, so `node_modules` leaked into the Code tab on
    /// Windows. Component matching handles both separators.
    #[test]
    fn test_should_skip_path_windows_separators() {
        use std::path::PathBuf;
        // PathBuf::from with backslashes is parsed as separators on Windows and
        // as a single component on Unix, so build the path from components to
        // exercise the component matcher identically on both platforms.
        let nested: PathBuf = ["node_modules", ".cache", "@babel", "fixture.cjs"]
            .iter()
            .collect();
        assert!(should_skip_path(&nested));

        let real: PathBuf = ["src", "app", "page.tsx"].iter().collect();
        assert!(!should_skip_path(&real));
    }
}
