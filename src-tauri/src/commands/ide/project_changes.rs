//! Lightweight project change checks used by automatic thumbnail refresh.

use crate::errors::CommandError;
use crate::types::{ProjectMetadata, ProjectType};
use crate::utils::validate_project_path;
use ignore::{DirEntry, WalkBuilder};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::Path;

const MAX_SCAN_DEPTH: usize = 32;
const GENERATED_DIRS: &[&str] = &[
    ".git",
    ".shipstudio",
    ".next",
    ".nuxt",
    ".output",
    ".svelte-kit",
    ".astro",
    ".turbo",
    ".cache",
    ".parcel-cache",
    ".vite",
    ".vercel",
    ".expo",
    ".gradle",
    ".dart_tool",
    ".angular",
    ".yarn",
    ".pnpm-store",
    ".bun",
    ".npm",
    "node_modules",
    "dist",
    "build",
    "out",
    "storybook-static",
    "coverage",
    "target",
    "vendor",
    "Pods",
    "DerivedData",
    "__pycache__",
];

fn include_entry(entry: &DirEntry, include_build_assets: bool) -> bool {
    if entry.depth() == 0 {
        return true;
    }
    let is_generated_directory = entry.file_type().is_some_and(|kind| kind.is_dir())
        && GENERATED_DIRS.contains(&entry.file_name().to_string_lossy().as_ref());
    !(is_generated_directory
        && !(include_build_assets && entry.file_name().to_string_lossy() == "build"))
}

fn fingerprint_project(root: &Path) -> Result<String, CommandError> {
    // `build/` is authored content for projects served by the static server,
    // including generic projects explicitly opted into static serving. Keep
    // excluding it for detected frameworks where it is generated output.
    let project_type = crate::commands::projects::detect_project_type(root);
    let force_static_serve = std::fs::read_to_string(root.join(".shipstudio/project.json"))
        .ok()
        .and_then(|contents| serde_json::from_str::<ProjectMetadata>(&contents).ok())
        .and_then(|metadata| metadata.force_static_serve)
        .unwrap_or(false);
    let include_build_assets = project_type == ProjectType::Statichtml
        || (force_static_serve
            && matches!(project_type, ProjectType::Generic | ProjectType::Unknown));
    let walker = WalkBuilder::new(root)
        .hidden(false)
        .ignore(false)
        .git_ignore(false)
        .git_global(false)
        .git_exclude(false)
        .parents(false)
        .max_depth(Some(MAX_SCAN_DEPTH))
        .sort_by_file_name(|left, right| left.cmp(right))
        .filter_entry(move |entry| include_entry(entry, include_build_assets))
        .build();

    let mut hasher = DefaultHasher::new();
    for result in walker {
        let entry = result.map_err(|error| {
            CommandError::from(format!("Failed to inspect project files: {error}"))
        })?;
        if entry.depth() == 0 {
            continue;
        }

        let relative_path = entry.path().strip_prefix(root).map_err(|error| {
            CommandError::from(format!("Failed to resolve a project file path: {error}"))
        })?;
        let metadata = std::fs::symlink_metadata(entry.path()).map_err(|error| {
            CommandError::from(format!("Failed to inspect a project file: {error}"))
        })?;
        relative_path.hash(&mut hasher);
        metadata.len().hash(&mut hasher);
        metadata
            .modified()
            .ok()
            .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos())
            .hash(&mut hasher);
        metadata.file_type().is_dir().hash(&mut hasher);
        metadata.file_type().is_symlink().hash(&mut hasher);
    }

    Ok(format!("{:016x}", hasher.finish()))
}

/// Return a stable metadata fingerprint of the project's non-generated files.
///
/// This includes untracked files and works for Vite, Astro, and other project
/// types without relying on the built-in static server's file-change event.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub async fn get_project_change_fingerprint(project_path: String) -> Result<String, CommandError> {
    let project = validate_project_path(&project_path)?;
    tokio::task::spawn_blocking(move || fingerprint_project(&project))
        .await
        .map_err(|error| CommandError::from(format!("Project change scan failed: {error}")))?
}

#[cfg(test)]
mod tests {
    use super::fingerprint_project;
    use std::fs;

    #[test]
    fn fingerprint_includes_untracked_files_even_when_gitignore_would_hide_them() {
        let project = tempfile::tempdir().expect("temporary project directory");
        fs::create_dir_all(project.path().join(".git")).expect("git directory");
        fs::write(project.path().join(".gitignore"), "src/\n").expect("gitignore");
        let before = fingerprint_project(project.path()).expect("initial fingerprint");

        fs::create_dir_all(project.path().join("src")).expect("source directory");
        fs::write(project.path().join("src/App.tsx"), "export default 1").expect("source file");

        let after = fingerprint_project(project.path()).expect("updated fingerprint");
        assert_ne!(before, after);
    }

    #[test]
    fn fingerprint_skips_generated_files() {
        let project = tempfile::tempdir().expect("temporary project directory");
        fs::write(project.path().join("index.html"), "<main />").expect("source file");
        let before = fingerprint_project(project.path()).expect("initial fingerprint");

        fs::create_dir_all(project.path().join("node_modules/pkg")).expect("generated directory");
        fs::create_dir_all(project.path().join("dist")).expect("build directory");
        fs::write(
            project.path().join("node_modules/pkg/output.js"),
            "generated",
        )
        .expect("module");
        fs::write(project.path().join("dist/index.html"), "generated").expect("build output");

        let after = fingerprint_project(project.path()).expect("updated fingerprint");
        assert_eq!(before, after);
    }

    #[test]
    fn static_site_fingerprint_includes_served_build_assets() {
        let project = tempfile::tempdir().expect("temporary project directory");
        fs::write(
            project.path().join("index.html"),
            "<link rel='stylesheet' href='/build/site.css'>",
        )
        .unwrap();
        fs::create_dir_all(project.path().join("build")).unwrap();
        let stylesheet = project.path().join("build/site.css");
        fs::write(&stylesheet, "body { color: red }").unwrap();
        let before = fingerprint_project(project.path()).expect("initial fingerprint");
        std::thread::sleep(std::time::Duration::from_millis(2));
        fs::write(&stylesheet, "body { color: blue }").unwrap();
        let after = fingerprint_project(project.path()).expect("updated fingerprint");
        assert_ne!(before, after);
    }

    #[test]
    fn forced_static_generic_fingerprint_includes_served_build_assets() {
        let project = tempfile::tempdir().expect("temporary project directory");
        fs::write(project.path().join("index.html"), "<main>Static</main>").unwrap();
        fs::write(project.path().join("package.json"), "{} ").unwrap();
        fs::create_dir_all(project.path().join(".shipstudio")).unwrap();
        fs::write(
            project.path().join(".shipstudio/project.json"),
            r#"{"force_static_serve":true}"#,
        )
        .unwrap();
        fs::create_dir_all(project.path().join("build")).unwrap();
        let stylesheet = project.path().join("build/site.css");
        fs::write(&stylesheet, "body { color: red } ").unwrap();
        let before = fingerprint_project(project.path()).expect("initial fingerprint");
        std::thread::sleep(std::time::Duration::from_millis(2));
        fs::write(&stylesheet, "body { color: blue }").unwrap();
        let after = fingerprint_project(project.path()).expect("updated fingerprint");
        assert_ne!(before, after);
    }

    #[test]
    fn framework_fingerprint_keeps_build_excluded_even_when_forced_static() {
        let project = tempfile::tempdir().expect("temporary project directory");
        fs::write(project.path().join("index.html"), "<main>Framework</main>").unwrap();
        fs::write(
            project.path().join("package.json"),
            r#"{"dependencies":{"next":"1"}}"#,
        )
        .unwrap();
        fs::write(
            project.path().join("next.config.js"),
            "module.exports = {};",
        )
        .unwrap();
        fs::create_dir_all(project.path().join(".shipstudio")).unwrap();
        fs::write(
            project.path().join(".shipstudio/project.json"),
            r#"{"force_static_serve":true}"#,
        )
        .unwrap();
        fs::create_dir_all(project.path().join("build")).unwrap();
        let before = fingerprint_project(project.path()).expect("initial fingerprint");
        fs::write(project.path().join("build/site.css"), "generated").unwrap();
        let after = fingerprint_project(project.path()).expect("updated fingerprint");
        assert_eq!(before, after);
    }
}
