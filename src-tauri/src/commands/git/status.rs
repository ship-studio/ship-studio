//! Git status and diff commands — change detection, file diffs, branch status.

use crate::cache::GIT_CACHE;
use crate::errors::CommandError;
use crate::types::{BranchStatus, ChangedFile};
use crate::utils::validate_project_path;
use tracing::warn;

// Network git ops (fetch) go through the workspace-scoped helper in the parent
// module, so they authenticate as the project's workspace GitHub login.
use super::run_git_net;

use super::git_has_uncommitted_changes;

/// Cap git stderr carried inside an error message so a pathological failure
/// (e.g. a hook dumping its whole log, or `git diff` printing its entire
/// `--no-index` usage text) can't flood the toast/telemetry, while keeping
/// enough text to diagnose the actual cause (issues #547, #912).
///
/// `pub(crate)` rather than `pub(super)`: the conflict commands run git from
/// outside this module and have exactly the same problem.
pub(crate) fn truncate_stderr(stderr: &str) -> String {
    const MAX: usize = 500;
    if stderr.len() <= MAX {
        return stderr.to_string();
    }
    // Cut on a char boundary at or below MAX so multi-byte text can't panic.
    let cut = (0..=MAX)
        .rev()
        .find(|i| stderr.is_char_boundary(*i))
        .unwrap_or(0);
    format!("{}…", &stderr[..cut])
}

/// Failure message for a non-zero `git status` exit. Git can die with a
/// completely silent stderr (killed by the OS, exec-level failure) — the old
/// unconditional `: {stderr}` suffix then produced "Failed to get git
/// status: " with zero diagnostic signal (issue #682). Fall back to the exit
/// code so telemetry always carries *something* — and for a signal death,
/// name the signal (issue #1088).
fn git_status_failure_message(
    stderr_trimmed: &str,
    exit_code: Option<i32>,
    signal: Option<i32>,
) -> String {
    if stderr_trimmed.is_empty() {
        return match (exit_code, signal) {
            (Some(code), _) => format!("Failed to get git status (exit {code})"),
            (None, Some(sig)) => format!(
                "Failed to get git status: git was terminated by {}",
                crate::external_command::describe_signal(sig)
            ),
            (None, None) => "Failed to get git status (terminated by signal)".to_string(),
        };
    }
    // Include (truncated) stderr — a bare "Failed to get git status" is
    // undiagnosable and buckets unrelated root causes under one
    // fingerprint (issue #547, same class as #252).
    format!(
        "Failed to get git status: {}",
        truncate_stderr(stderr_trimmed)
    )
}

#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub async fn check_git_has_changes(project_path: String) -> Result<bool, CommandError> {
    // Check cache first
    if let Some(cached) = GIT_CACHE.get_has_changes(&project_path) {
        return Ok(cached);
    }

    let project = validate_project_path(&project_path)?;
    let git_dir = project.join(".git");

    // Not a git repo = no changes to track
    if !git_dir.exists() {
        return Ok(false);
    }

    // Check for uncommitted changes (staged or unstaged tracked files only)
    if git_has_uncommitted_changes(&project)? {
        GIT_CACHE.set_has_changes(&project_path, true);
        return Ok(true);
    }

    // Check for unpushed commits
    let unpushed = crate::utils::git_command_in(&project)?
        .args(["--no-pager", "log", "@{u}..", "-1", "--format=%H"])
        .output();

    let result = match unpushed {
        Ok(output) => {
            let has_unpushed = !String::from_utf8_lossy(&output.stdout).trim().is_empty();
            Ok(has_unpushed)
        }
        Err(_) => {
            // No upstream set, check if we have commits
            let commits = crate::utils::git_command_in(&project)?
                .args(["--no-pager", "log", "--oneline", "-1"])
                .output()
                .map_err(|e| e.to_string())?;

            Ok(!String::from_utf8_lossy(&commits.stdout).trim().is_empty())
        }
    };

    // Cache the result
    if let Ok(has_changes) = result {
        GIT_CACHE.set_has_changes(&project_path, has_changes);
    }

    result
}

/// Get list of files with uncommitted changes (staged and unstaged, tracked files only)
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub async fn get_changed_files(project_path: String) -> Result<Vec<ChangedFile>, CommandError> {
    // Check cache first
    if let Some(cached) = GIT_CACHE.get_changed_files(&project_path) {
        return Ok(cached);
    }

    let project = validate_project_path(&project_path)?;
    let git_dir = project.join(".git");

    // Not a git repo = no changed files
    if !git_dir.exists() {
        return Ok(vec![]);
    }

    // Run git status --porcelain (include untracked files)
    let output = crate::utils::git_command_in(&project)?
        .args(["status", "--porcelain"])
        .output()
        .map_err(|e| e.to_string())?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        // Environment gaps (unaccepted Xcode license, missing CLT, macOS TCC
        // denial) are expected machine states with a user-side fix, not app
        // malfunctions (issues #603/#546).
        if let Some(gap) = crate::utils::git_environment_gap(&stderr) {
            warn!(error = %stderr.trim(), "git blocked by an environment gap while getting status");
            return Err(gap);
        }
        if stderr.trim().is_empty() {
            if let Some(gap) = crate::utils::git_exit_code_gap(output.status.code()) {
                warn!(exit_code = ?output.status.code(), "git status died silently with a known Windows crash code");
                return Err(gap);
            }
        }
        return Err(git_status_failure_message(
            stderr.trim(),
            output.status.code(),
            crate::external_command::exit_signal(&output.status),
        )
        .into());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut files: Vec<ChangedFile> = Vec::new();

    for line in stdout.lines() {
        if line.len() < 3 {
            continue;
        }

        // Git status --porcelain format: XY filename
        // X = status in staging area, Y = status in working tree
        let status_chars = &line[0..2];
        let path = line[3..].trim().to_string();

        // Skip empty paths
        if path.is_empty() {
            continue;
        }

        // Determine the status based on git status codes
        let status = match status_chars.chars().collect::<Vec<char>>().as_slice() {
            ['?', '?'] => "untracked",
            ['D', _] | [_, 'D'] => "deleted",
            ['A', _] | [_, 'A'] => "added",
            ['R', _] | [_, 'R'] => "renamed",
            _ => "modified",
        };

        files.push(ChangedFile {
            path,
            status: status.to_string(),
        });
    }

    // Cache the result
    GIT_CACHE.set_changed_files(&project_path, files.clone());

    Ok(files)
}

/// Get the diff for a single uncommitted file
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub async fn get_file_diff(
    project_path: String,
    file_path: String,
) -> Result<crate::types::FileDiff, CommandError> {
    let validated_path = validate_project_path(&project_path)?;

    // Run git diff HEAD -- <filepath> to get all uncommitted changes
    let output = crate::utils::git_command_in(&validated_path)?
        .args(["diff", "HEAD", "--", &file_path])
        .output()
        .map_err(|e| e.to_string())?;

    let diff_content = String::from_utf8_lossy(&output.stdout).to_string();

    // If diff is empty, the file might be untracked (new file)
    if diff_content.trim().is_empty() {
        // Check if file is untracked
        let status_output = crate::utils::git_command_in(&validated_path)?
            .args(["status", "--porcelain", "--", &file_path])
            .output()
            .map_err(|e| e.to_string())?;

        let status = String::from_utf8_lossy(&status_output.stdout);

        // If status starts with "??" or "A ", it's a new file
        if status.starts_with("??") || status.starts_with("A ") {
            // Read the file content and return as all additions
            let full_path = validated_path.join(&file_path);
            let content = std::fs::read_to_string(&full_path)
                .map_err(|e| format!("Failed to read file: {e}"))?;

            let line_count = content.lines().count() as u32;

            return Ok(crate::types::FileDiff {
                file_path,
                is_new_file: true,
                is_deleted: false,
                is_binary: false,
                content,
                additions: line_count,
                deletions: 0,
            });
        }
    }

    // Check if file was deleted
    let is_deleted = diff_content.contains("deleted file mode");

    // Check if binary file
    let is_binary = diff_content.contains("Binary files");

    // Count additions and deletions
    let additions = diff_content
        .lines()
        .filter(|l| l.starts_with('+') && !l.starts_with("+++"))
        .count() as u32;
    let deletions = diff_content
        .lines()
        .filter(|l| l.starts_with('-') && !l.starts_with("---"))
        .count() as u32;

    Ok(crate::types::FileDiff {
        file_path,
        is_new_file: false,
        is_deleted,
        is_binary,
        content: diff_content,
        additions,
        deletions,
    })
}

#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub async fn get_branch_status(project_path: String) -> Result<BranchStatus, CommandError> {
    let validated_path = validate_project_path(&project_path)?;

    // Check for local changes (tracked files only)
    let local_changes = git_has_uncommitted_changes(&validated_path)?;

    // Fetch latest from origin (log errors but don't fail)
    match run_git_net(&["fetch", "origin"], &validated_path, "fetch origin").await {
        Ok(output) if !output.status.success() => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            // Don't log if it's just a network issue or no remote
            if !stderr.contains("Could not resolve host")
                && !stderr.contains("Could not read from remote")
            {
                warn!(error = %stderr, "git fetch failed");
            }
        }
        Err(e) => {
            warn!(error = %e, "git fetch failed/timed out");
        }
        _ => {}
    }

    // Check if staging branch exists on remote
    let staging_check = crate::utils::git_command_in(&validated_path)?
        .args(["ls-remote", "--heads", "origin", "staging"])
        .output()
        .map_err(|e| e.to_string())?;

    let staging_exists = !String::from_utf8_lossy(&staging_check.stdout)
        .trim()
        .is_empty();

    // Get commits ahead/behind for staging
    let (staging_ahead, staging_behind) = if staging_exists {
        let output = crate::utils::git_command_in(&validated_path)?
            .args([
                "rev-list",
                "--left-right",
                "--count",
                "HEAD...origin/staging",
            ])
            .output()
            .map_err(|e| e.to_string())?;

        let counts = String::from_utf8_lossy(&output.stdout);
        let parts: Vec<&str> = counts.trim().split('\t').collect();
        if parts.len() == 2 {
            (parts[0].parse().unwrap_or(0), parts[1].parse().unwrap_or(0))
        } else {
            (0, 0)
        }
    } else {
        (0, 0)
    };

    // Get commits ahead/behind for main
    let output = crate::utils::git_command_in(&validated_path)?
        .args(["rev-list", "--left-right", "--count", "HEAD...origin/main"])
        .output();

    let (main_ahead, main_behind) = if let Ok(output) = output {
        let counts = String::from_utf8_lossy(&output.stdout);
        let parts: Vec<&str> = counts.trim().split('\t').collect();
        if parts.len() == 2 {
            (parts[0].parse().unwrap_or(0), parts[1].parse().unwrap_or(0))
        } else {
            (0, 0)
        }
    } else {
        (0, 0)
    };

    Ok(BranchStatus {
        local_changes,
        staging_ahead,
        staging_behind,
        main_ahead,
        main_behind,
        staging_exists,
    })
}

#[cfg(test)]
mod tests {
    use super::{git_status_failure_message, truncate_stderr};

    #[test]
    fn truncate_stderr_passes_short_text_through() {
        let msg = "fatal: this repository is corrupt";
        assert_eq!(truncate_stderr(msg), msg);
        assert_eq!(truncate_stderr(""), "");
    }

    #[test]
    fn truncate_stderr_caps_long_text_with_ellipsis() {
        let long = "x".repeat(2000);
        let out = truncate_stderr(&long);
        assert!(out.len() < 600, "must be capped, got {} bytes", out.len());
        assert!(out.ends_with('…'));
    }

    #[test]
    fn truncate_stderr_respects_char_boundaries() {
        // Multi-byte chars straddling the cap must not panic.
        let long = "é".repeat(600);
        let out = truncate_stderr(&long);
        assert!(out.ends_with('…'));
    }

    #[test]
    fn status_failure_keeps_stderr_when_present() {
        assert_eq!(
            git_status_failure_message("fatal: bad object HEAD", Some(128), None),
            "Failed to get git status: fatal: bad object HEAD"
        );
    }

    // The #682 shape: non-zero exit with a silent stderr must carry the exit
    // code instead of trailing off after a colon.
    #[test]
    fn status_failure_falls_back_to_exit_code_when_stderr_is_empty() {
        assert_eq!(
            git_status_failure_message("", Some(128), None),
            "Failed to get git status (exit 128)"
        );
    }

    #[test]
    fn status_failure_names_signal_death_when_no_exit_code() {
        assert_eq!(
            git_status_failure_message("", None, None),
            "Failed to get git status (terminated by signal)"
        );
    }

    // Issue #1088: "Failed to get git status (terminated by signal)" never
    // said which signal, though ExitStatus::signal() knows.
    #[test]
    fn status_failure_names_the_signal_when_known() {
        assert_eq!(
            git_status_failure_message("", None, Some(9)),
            "Failed to get git status: git was terminated by signal 9 (SIGKILL) — likely killed \
             by the operating system, e.g. because it ran out of memory"
        );
        assert_eq!(
            git_status_failure_message("", None, Some(31)),
            "Failed to get git status: git was terminated by signal 31"
        );
    }
}
