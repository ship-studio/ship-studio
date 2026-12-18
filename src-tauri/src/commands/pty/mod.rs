//! # PTY Terminal Commands
//!
//! Commands for pseudo-terminal management and port operations.
//! Supports multi-window isolation by tracking PTY ownership per window.

#[cfg(windows)]
mod job;
mod spawn;
mod stream;

pub use spawn::*;
pub use stream::*;

use crate::errors::CommandError;
use crate::utils::{create_command, get_extended_path};
use std::collections::HashMap;
use std::sync::atomic::AtomicU32;
use std::sync::{LazyLock, Mutex};

/// Counter for generating unique PTY IDs
pub(super) static PTY_ID_COUNTER: AtomicU32 = AtomicU32::new(1);

/// Information about a spawned PTY process
pub(super) struct PtyInfo {
    /// OS process ID
    pub(super) pid: u32,
    /// Window label that owns this PTY (for multi-window isolation)
    pub(super) window_label: String,
    /// Project path this PTY is associated with. `None` means the PTY is not
    /// scoped to a single project (rare — present mainly for back-compat with
    /// callers that haven't been updated yet). Required for the background-
    /// sessions rail to know which PTYs belong to which pinned project.
    pub(super) project_path: Option<String>,
}

/// Global registry of spawned PTY processes
/// Maps our internal PTY ID -> PtyInfo (PID + window label)
pub(super) static PTY_REGISTRY: LazyLock<Mutex<HashMap<u32, PtyInfo>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Lowest PID we will ever signal.
///
/// `kill(2)` gives PIDs below 2 a meaning that has nothing to do with "this
/// process": **0 is every process in the caller's own process group** — which
/// is Ship Studio — and 1 is init/launchd. A dev server is never either one,
/// so anything under this floor is a bug in the caller, not a process to kill.
///
/// This floor exists because of a real incident, not as defensive decoration:
/// the frontend registered `pty.pid` from tauri-pty, which is the plugin's
/// session *handler* (an `AtomicU32` counter starting at 0), not an OS PID.
/// The first dev server of every app session therefore registered as PID 0,
/// and tearing it down ran `kill -TERM 0` → `kill -9 0`, SIGKILLing Ship
/// Studio's own process group. The app vanished mid-frame with no crash
/// report, no `RunEvent::Exit` cleanup, and a log that simply stopped — five
/// times in one day before anyone traced it. The registration is fixed at the
/// source too, but the floor is what makes "the app kills itself" structurally
/// impossible rather than merely unlikely.
const LOWEST_SIGNALABLE_PID: u32 = 2;

/// True when `pid` is safe to pass to `kill`. See [`LOWEST_SIGNALABLE_PID`].
pub(super) fn is_signalable_pid(pid: u32) -> bool {
    pid >= LOWEST_SIGNALABLE_PID
}

/// Check if a process with the given PID is still running
#[cfg(unix)]
pub(super) fn is_process_running(pid: u32) -> bool {
    // `kill -0 0` succeeds for as long as WE are alive (it probes our own
    // process group), so without this guard a bogus 0 reads as "still
    // running" forever and pushes every caller down its force-kill path.
    if !is_signalable_pid(pid) {
        return false;
    }
    // kill -0 checks if process exists without actually sending a signal
    create_command("kill")
        .args(["-0", &pid.to_string()])
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

/// Kill a process by PID with graceful shutdown
pub(super) fn kill_process(pid: u32) {
    if !is_signalable_pid(pid) {
        tracing::error!(
            pid,
            "Refusing to kill PID {pid}: signalling it would hit Ship Studio's own \
             process group (0) or launchd (1), not a child process"
        );
        return;
    }

    #[cfg(unix)]
    {
        // Send SIGTERM first for graceful shutdown
        let _ = create_command("kill")
            .args(["-TERM", &pid.to_string()])
            .output();

        // Wait up to 2 seconds for graceful termination, checking every 100ms
        let max_wait_ms = 2000;
        let check_interval_ms = 100;
        let mut waited_ms = 0;

        while waited_ms < max_wait_ms {
            std::thread::sleep(std::time::Duration::from_millis(check_interval_ms));
            waited_ms += check_interval_ms;

            if !is_process_running(pid) {
                // Process terminated gracefully
                return;
            }
        }

        // Force kill if still running after grace period
        if is_process_running(pid) {
            let _ = create_command("kill")
                .args(["-9", &pid.to_string()])
                .output();
        }
    }

    #[cfg(windows)]
    {
        // /T kills the entire process tree (cmd.exe + child node.exe, etc.)
        let _ = create_command("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .output();
    }
}

/// Get the reserved port for a `(window, project)` pair, if any.
/// Returns None if no port is reserved for this pair.
#[tauri::command]
#[tracing::instrument]
pub fn get_reserved_port_for_window(window_label: String, project_path: String) -> Option<u16> {
    tracing::info!(
        "get_reserved_port_for_window called: window='{}', project='{}'",
        window_label,
        project_path
    );
    let result = crate::state::get_reserved_port(&window_label, &project_path);
    tracing::info!(
        "get_reserved_port_for_window returning {:?} for ({}, {})",
        result,
        window_label,
        project_path
    );
    result
}

/// Find and reserve an available port for a `(window, project)` pair.
/// Atomically finds a port and reserves it. If the pair already holds one,
/// returns it (idempotent) — different projects in the same window each get
/// their own port independently.
#[tauri::command]
#[tracing::instrument]
pub fn find_and_reserve_port(
    window_label: String,
    project_path: String,
    preferred_port: u16,
) -> Result<u16, CommandError> {
    let (port, _) = find_and_reserve_port_inner(&window_label, &project_path, preferred_port)?;
    if !crate::state::claim_project_port(&window_label, &project_path, port) {
        return Err(CommandError::expected(
            "The dev server port reservation changed before it could be claimed",
        ));
    }
    Ok(port)
}

/// Result of reserving a port, including whether this operation created it.
#[derive(serde::Serialize)]
pub struct PortReservationResult {
    port: u16,
    newly_reserved: bool,
}

/// Find and reserve a port while returning reservation ownership to callers.
#[tauri::command]
#[tracing::instrument]
pub fn find_and_reserve_port_with_ownership(
    window_label: String,
    project_path: String,
    preferred_port: u16,
) -> Result<PortReservationResult, CommandError> {
    let (port, newly_reserved) =
        find_and_reserve_port_inner(&window_label, &project_path, preferred_port)?;
    Ok(PortReservationResult {
        port,
        newly_reserved,
    })
}

fn find_and_reserve_port_inner(
    window_label: &str,
    project_path: &str,
    preferred_port: u16,
) -> Result<(u16, bool), CommandError> {
    use std::net::TcpListener;

    tracing::info!(
        "find_and_reserve_port called: window='{}', project='{}', preferred_port={}",
        window_label,
        project_path,
        preferred_port
    );

    if let Some(existing_port) = crate::state::get_reserved_port(window_label, project_path) {
        return Ok((existing_port, false));
    }

    // Keep the historical maximum of 100 candidates while including 65535.
    for port in port_candidates(preferred_port) {
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            if let Some((reserved_port, newly_reserved)) =
                crate::state::reserve_port_if_unclaimed(window_label, project_path, port)
            {
                return Ok((reserved_port, newly_reserved));
            }
        }
    }

    Err((format!(
        "Could not find available port in range {}-{}",
        preferred_port,
        preferred_port.saturating_add(99)
    ))
    .into())
}

fn port_candidates(preferred_port: u16) -> std::ops::RangeInclusive<u16> {
    preferred_port..=preferred_port.saturating_add(99)
}

#[cfg(test)]
mod port_reservation_tests {
    use super::port_candidates;

    #[test]
    fn candidate_range_keeps_one_hundred_ports_and_includes_65535() {
        assert_eq!(port_candidates(3000).count(), 100);
        assert_eq!(port_candidates(65535).collect::<Vec<_>>(), vec![65535]);
        assert_eq!(port_candidates(65500).last(), Some(65535));
    }
}

/// Release a reserved port for a `(window, project)` pair.
/// Called when a project's dev server is deliberately stopped or the project
/// is being torn down. For window-wide cleanup on close, the backend calls
/// `release_port_for_window` directly.
#[tauri::command]
#[tracing::instrument]
pub fn release_reserved_port(
    window_label: String,
    project_path: String,
) -> Result<(), CommandError> {
    tracing::info!(
        "release_reserved_port called: window='{}', project='{}'",
        window_label,
        project_path
    );
    crate::state::release_port_for_project(&window_label, &project_path);
    Ok(())
}

/// Release a reservation only if it still refers to the supplied port.
#[tauri::command]
#[tracing::instrument]
pub fn release_reserved_port_if_matches(
    window_label: String,
    project_path: String,
    port: u16,
) -> Result<bool, CommandError> {
    // This only removes an in-memory reservation keyed by the exact path. The
    // project may already have been renamed or deleted, so filesystem
    // validation here would prevent late timeout cleanup from releasing it.
    Ok(crate::state::release_port_for_project_if_matches(
        &window_label,
        &project_path,
        port,
    ))
}

/// Check whether a listening socket belongs to a process launched by this
/// project's registered PTY. Used only when a quiet custom server has no
/// recognizable URL banner; an HTTP response alone is not sufficient evidence.
#[tauri::command]
#[tracing::instrument]
pub async fn project_pty_owns_listener(
    window_label: String,
    project_path: String,
    port: u16,
) -> Result<bool, CommandError> {
    use std::collections::HashSet;

    crate::utils::validate_project_path(&project_path)?;

    let registered: HashSet<u32> = PTY_REGISTRY
        .lock()
        .map_err(|_| CommandError::Other {
            message: "PTY registry unavailable".into(),
        })?
        .values()
        .filter(|pty| {
            pty.window_label == window_label
                && pty.project_path.as_deref() == Some(project_path.as_str())
        })
        .map(|pty| pty.pid)
        .collect();
    if registered.is_empty() {
        return Ok(false);
    }

    #[cfg(unix)]
    let (listener_pids, parents) = {
        use crate::external_command::run_with_timeout;
        use crate::utils::create_command;

        let mut lsof = create_command("lsof");
        lsof.args(["-nP", "-t", &format!("-iTCP:{port}"), "-sTCP:LISTEN"]);
        let listener_output = run_with_timeout(
            tokio::process::Command::from(lsof),
            "lsof listening port",
            3,
        )
        .await;
        let Ok(output) = listener_output else {
            return Ok(false);
        };
        if !output.status.success() {
            return Ok(false);
        }
        let listener_pids = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| line.trim().parse::<u32>().ok())
            .collect::<Vec<_>>();
        if listener_pids.is_empty() {
            return Ok(false);
        }

        let mut ps = create_command("ps");
        ps.args(["-axo", "pid=,ppid="]);
        let process_output =
            run_with_timeout(tokio::process::Command::from(ps), "ps process table", 3).await;
        let Ok(output) = process_output else {
            return Ok(false);
        };
        if !output.status.success() {
            return Ok(false);
        }
        let parents = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| {
                let mut fields = line.split_whitespace();
                Some((fields.next()?.parse().ok()?, fields.next()?.parse().ok()?))
            })
            .collect::<std::collections::HashMap<u32, u32>>();
        (listener_pids, parents)
    };

    #[cfg(windows)]
    let (listener_pids, parents) = {
        use crate::external_command::run_with_timeout;
        use crate::utils::create_command;

        let mut netstat = create_command("netstat");
        netstat.args(["-ano", "-p", "tcp"]);
        let listener_output = run_with_timeout(
            tokio::process::Command::from(netstat),
            "netstat listening ports",
            3,
        )
        .await;
        let Ok(output) = listener_output else {
            return Ok(false);
        };
        if !output.status.success() {
            return Ok(false);
        }
        let port_suffix = format!(":{port}");
        let listener_pids = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| {
                let fields: Vec<_> = line.split_whitespace().collect();
                (fields.len() >= 5
                    && fields[0] == "TCP"
                    && fields[1].ends_with(&port_suffix)
                    && fields[3].eq_ignore_ascii_case("LISTENING"))
                .then(|| fields[4].parse().ok())
                .flatten()
            })
            .collect::<Vec<u32>>();
        if listener_pids.is_empty() {
            return Ok(false);
        }

        let mut powershell = create_command("powershell");
        powershell.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress",
            ]);
        let process_output = run_with_timeout(
            tokio::process::Command::from(powershell),
            "PowerShell process table",
            3,
        )
        .await;
        let Ok(output) = process_output else {
            return Ok(false);
        };
        if !output.status.success() {
            return Ok(false);
        }
        let Ok(processes) = serde_json::from_slice::<serde_json::Value>(&output.stdout) else {
            return Ok(false);
        };
        let rows = processes
            .as_array()
            .cloned()
            .unwrap_or_else(|| vec![processes]);
        let parents = rows
            .iter()
            .filter_map(|row| {
                Some((
                    row.get("ProcessId")?.as_u64()? as u32,
                    row.get("ParentProcessId")?.as_u64()? as u32,
                ))
            })
            .collect::<std::collections::HashMap<u32, u32>>();
        (listener_pids, parents)
    };

    #[cfg(not(any(unix, windows)))]
    let (listener_pids, parents): (Vec<u32>, std::collections::HashMap<u32, u32>) =
        (Vec::new(), std::collections::HashMap::new());

    // Walk the same parent table on each platform. Package managers and custom
    // server commands commonly bind from a child of the registered PTY.
    for mut pid in listener_pids {
        for _ in 0..64 {
            if registered.contains(&pid) {
                return Ok(true);
            }
            let Some(&parent) = parents.get(&pid) else {
                break;
            };
            if parent == 0 || parent == pid {
                break;
            }
            pid = parent;
        }
    }
    Ok(false)
}

/// Get the extended PATH that includes nvm, Homebrew, and other common tool locations.
///
/// This is needed for the frontend PTY spawn since macOS apps don't inherit shell PATH.
#[tauri::command]
#[tracing::instrument]
pub fn get_shell_path() -> String {
    get_extended_path()
}

/// Get essential system environment variables needed for the dev server PTY.
///
/// On Windows, the PTY env replaces the parent environment, so we need to
/// forward critical system vars (SystemRoot, COMSPEC, PATHEXT, TEMP, etc.)
/// that Node.js and cmd.exe require to function.
/// On macOS/Linux, returns an empty map (the Unix env vars are hardcoded in the frontend).
#[tauri::command]
#[tracing::instrument]
pub fn get_system_env() -> std::collections::HashMap<String, String> {
    #[allow(unused_mut)]
    let mut env = std::collections::HashMap::new();

    #[cfg(windows)]
    {
        // These are required for Node.js, npm, and cmd.exe to work on Windows
        let keys = [
            "PATH",
            "SystemRoot",
            "COMSPEC",
            "PATHEXT",
            "TEMP",
            "TMP",
            "USERPROFILE",
            "HOMEDRIVE",
            "HOMEPATH",
            "APPDATA",
            "LOCALAPPDATA",
            "ProgramData",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "CommonProgramFiles",
            "windir",
            "NUMBER_OF_PROCESSORS",
            "PROCESSOR_ARCHITECTURE",
            "OS",
            "USERNAME",
        ];
        for key in keys {
            if let Ok(val) = std::env::var(key) {
                env.insert(key.to_string(), val);
            }
        }
    }

    env
}

#[cfg(test)]
mod pid_guard_tests {
    use super::*;

    /// The incident this guard exists for: tauri-pty hands out session
    /// handlers starting at 0, the frontend registered one as a PID, and
    /// `kill -TERM 0` signalled Ship Studio's own process group.
    #[test]
    fn pid_zero_is_never_signalable() {
        assert!(
            !is_signalable_pid(0),
            "PID 0 is the caller's own process group — signalling it kills Ship Studio"
        );
    }

    #[test]
    fn pid_one_is_never_signalable() {
        assert!(
            !is_signalable_pid(1),
            "PID 1 is launchd/init, never our child"
        );
    }

    #[test]
    fn real_pids_stay_signalable() {
        // The guard must not cost us the ability to kill actual dev servers.
        for pid in [2, 3, 42, 3814, 99_999] {
            assert!(
                is_signalable_pid(pid),
                "PID {pid} is a real process and must be killable"
            );
        }
    }

    /// `kill -0 0` succeeds while we are alive, so an unguarded liveness probe
    /// reports a bogus PID as "still running" forever — which pushed
    /// `kill_process` past its grace period and into `kill -9` every time.
    #[cfg(unix)]
    #[test]
    fn bogus_pids_never_read_as_running() {
        assert!(!is_process_running(0));
        assert!(!is_process_running(1));
    }

    /// Belt and braces: calling the killer with 0 must return without
    /// signalling anything. If this regresses, the test process (and the test
    /// runner's whole process group) is what gets killed — which is precisely
    /// the failure being guarded, so a regression is unmissable.
    #[cfg(unix)]
    #[test]
    fn killing_pid_zero_is_a_no_op() {
        kill_process(0);
        kill_process(1);
    }
}
