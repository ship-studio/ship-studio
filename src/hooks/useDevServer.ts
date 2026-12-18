/**
 * Hook for dev server lifecycle management — owns one dev-server handle per
 * project path so a retained project can reuse its server after a switch.
 *
 * `startServerForProject` phases: resolve workspace cwd (monorepo subpath) →
 * detect project type → dependency gate (`node_modules` missing sets
 * `needsInstall` and defers the spawn; Preview renders an install CTA) →
 * spawn per type: custom command for `generic`, static file server for
 * `statichtml`, skip entirely for mobile, `shopify theme dev` behind a
 * store-connected gate, plain `startDevServer` PTY otherwise → wire an exit
 * watcher that nulls the handle when the process dies externally (otherwise
 * `isServerRunning` lies and the next open "reuses" a dead server).
 *
 * Output pipeline: probe-line filter (liveness `GET /` pings, with a pending-
 * line buffer because PTY chunks aren't line-aligned) → 100KB ring buffer →
 * 300ms-throttled version bump that only re-renders for the active project.
 *
 * External callers see a single "current project" scalar API — `devServerPort`,
 * `projectType`, `customDevCommand`, `needsInstall`, output versions, plus
 * synthetic refs (`devServerRef`, `devServerOutputRef`) whose `.current`
 * getters read the map slot live — derived from the map keyed by the
 * `currentProjectPath` argument. Consumed by App.tsx, which feeds Preview,
 * the dev-logs pane, and useProjectLifecycle's reuse/restart decisions.
 *
 * Boundaries: lib/project (`startDevServer` PTY), lib/static-server,
 * lib/shopify, and `kill_port` / `clear_project_cache` invokes.
 *
 * Gotchas: `stopServer` sets `suppressed` BEFORE stopping so leaked PTY
 * onData listeners can't write into a buffer consumers believe is cleared;
 * the exit watcher only clears state when the map still points at the handle
 * it watched (a restart swaps handles under it); `currentPathRef` is synced
 * during render so handlers firing between `setCurrentProject` and the next
 * commit still target the right project.
 */

import { useState, useRef, useCallback, useMemo } from 'react';
import {
  startDevServer,
  DevServerHandle,
  getGenericDevCommand,
  getPackageDevScriptCommand,
  getDevServerPort,
  setCustomDevCommand as setCustomDevCommandApi,
  getWorkspaceSubpath,
  detectWorkspaces,
  resolveWorkspacePath,
  checkDependenciesInstalled,
  getForceStaticServe,
} from '../lib/project';
import { detectPackageManager } from '../lib/github';

/** Resolve the effective dev-server cwd for a project, logging any backend
 *  failure instead of silently swallowing it. A stale Tauri build (missing
 *  `get_workspace_subpath` command) would otherwise spawn dev servers from
 *  the wrong directory with no signal. Returns the repo root on failure. */
async function resolveDevServerCwd(projectPath: string): Promise<string> {
  try {
    const subpath = await getWorkspaceSubpath(projectPath);
    return resolveWorkspacePath(projectPath, subpath);
  } catch (err) {
    // A project folder that vanished while its session stayed open is a
    // by-design Expected state (canonicalize_tagged), not a bug — warn
    // instead of auto-filing a report (issue #1075).
    const context = { projectPath, error: formatCommandError(asCommandError(err)) };
    if (isProjectFolderGoneError(err)) {
      logger.warn('[DevServer] getWorkspaceSubpath failed; using repo root as cwd', context);
    } else {
      logger.error('[DevServer] getWorkspaceSubpath failed; using repo root as cwd', context);
    }
    return projectPath;
  }
}

async function resolveThumbnailDevServerCwd(projectPath: string): Promise<string> {
  let subpath: string | null;
  try {
    subpath = await getWorkspaceSubpath(projectPath);
  } catch {
    throw new Error(
      'Could not resolve this project’s workspace. Open the project and pick a workspace before generating its thumbnail.'
    );
  }

  // An empty string is the explicit monorepo-root choice from the picker;
  // only null means no workspace has been selected yet.
  if (subpath !== null) return resolveWorkspacePath(projectPath, subpath);

  let workspaces;
  try {
    workspaces = await detectWorkspaces(projectPath);
  } catch {
    throw new Error(
      'Could not resolve this project’s workspace. Open the project and pick a workspace before generating its thumbnail.'
    );
  }
  if (workspaces.length > 0) {
    throw new Error(
      'This project has multiple workspaces. Open the project and pick a workspace before generating its thumbnail.'
    );
  }
  return projectPath;
}
import {
  detectProjectType,
  startStaticServer,
  stopStaticServer,
  isMobileProjectType,
  ProjectType,
} from '../lib/static-server';
import { invoke } from '@tauri-apps/api/core';
import {
  createLoginPromptDetector,
  getShopifyStore,
  killStaleThemeDev,
  shopifyThemeDevCommand,
} from '../lib/shopify';
import { logger } from '../lib/logger';
import { withTimeout, withTimeoutFallback } from '../lib/withTimeout';
import { trackEvent } from '../lib/analytics';
import {
  findAndReservePortWithOwnership,
  getWindowLabel,
  releaseReservedPort,
  releaseReservedPortIfMatches,
} from '../lib/window';
import type { HealthTabPanelRef } from '../components/code/HealthTabPanel';
import { stripAnsi } from '../lib/ansi';
import { extractAnnouncedPort, preferredPortForProject } from '../lib/ports';
import { asCommandError, formatCommandError, isProjectFolderGoneError } from '../lib/errors';
import { useOptionalToast } from '../contexts/ToastContext';

/**
 * How long a restart waits for the dev-server PTY to come back.
 *
 * The budget exists so the restart button can't hang forever, not to police
 * how fast a machine is. 10s was too tight for what it was actually measuring:
 * by the time this window opens, the restart has already spent up to 5s on
 * `kill_port`, half a second of settle, and up to 10s clearing the project
 * cache — and the spawn itself has to resolve the package manager and get a
 * pseudo-terminal from an OS that is, by hypothesis, busy. Restarts on loaded
 * machines were timing out and leaving a stopped preview behind (issue #906).
 * The initial start path deliberately has no ceiling at all.
 */
const RESTART_SPAWN_TIMEOUT_MS = 30_000;
const THUMBNAIL_SERVER_READY_TIMEOUT_MS = 30_000;
const THUMBNAIL_SERVER_PROBE_TIMEOUT_MS = 1_000;
const THUMBNAIL_SERVER_POLL_INTERVAL_MS = 250;

/** Record of a dev-server process that died without Ship Studio stopping it. */
export interface DevServerUnexpectedExit {
  /** Exit code reported by the PTY, when known. 137 / -9 style codes usually
   *  mean an external `kill` (e.g. an agent freeing the port). */
  exitCode: number | null;
  /** Epoch ms when the exit watcher observed the death. */
  at: number;
}

export type ProjectDevServerStatus = 'starting' | 'ready' | 'stopped' | 'not-running';

/** Read-only lifecycle information for project rows and warm-preview reuse. */
export interface ProjectDevServerSnapshot {
  status: ProjectDevServerStatus;
  /** Host and port only, and only when this project's port is known. */
  address: string | null;
  /** Unique for each successful server start; null when no process is live. */
  instanceId: number | null;
}

/** All the per-project server state we track in the map. */
interface ProjectServerState {
  handle: DevServerHandle | null;
  /** Effective cwd used to spawn the server's PTY, including a selected workspace. */
  devServerCwd: string | null;
  serverInstanceId: number | null;
  /** Invalidates in-flight detection/spawn work when Stop is clicked. */
  startGeneration: number;
  starting: boolean;
  inFlightStart: Promise<unknown> | null;
  /** Static server is live only after its bind command resolves. */
  staticStarted: boolean;
  port: number;
  /** False until `port` holds a value that affirmatively belongs to THIS
   *  project — a reservation, a static-server bind, or a port the server
   *  announced in its own output. While false, `port` is just the 3000
   *  placeholder and must not be used for anything that writes per-project
   *  artifacts (thumbnail capture targets the port and saves under the
   *  project — a guessed port screenshots someone else's server). */
  portKnown: boolean;
  /** True only when this server process announced the port in its own output. */
  portAnnounced: boolean;
  type: ProjectType;
  /** True once project-type detection has completed, including a deliberate
   *  `unknown` result. Keeps the Preview surface mounted while detection is
   *  still in flight without treating an unpreviewable project as a web app. */
  projectTypeResolved: boolean;
  customCommand: string | null;
  /** `generic` projects only: the command that runs the dev-server cwd's own
   *  package.json `dev` script (e.g. "pnpm run dev" at a Turborepo root,
   *  issue #1105). Used when no custom command is configured; null when the
   *  package.json declares no `dev` script. */
  packageDevCommand: string | null;
  outputBuffer: string;
  healthBuffer: string;
  outputVersion: number;
  healthVersion: number;
  outputThrottleTimer: ReturnType<typeof setTimeout> | null;
  outputPending: boolean;
  healthThrottleTimer: ReturnType<typeof setTimeout> | null;
  healthPending: boolean;
  suppressed: boolean;
  /** Set when the dep check found `node_modules` missing — the dev server is
   *  intentionally not started; the Preview pane renders an install CTA
   *  instead. Null means deps are fine (or there's nothing to install). */
  needsInstall: { packageManager: string } | null;
  /** Carry-over of an incomplete trailing line between PTY chunks so the
   *  probe-line filter can match patterns split across chunk boundaries
   *  (the PTY emits chunks of arbitrary size — they are not line-aligned). */
  pendingOutputLine: string;
  /** Shopify themes only: watches output for `shopify theme dev`'s blocking
   *  "Press any key to open the login page" prompt. Lazily created; reset on
   *  every (re)spawn so each run can auto-answer the prompt once. */
  shopifyLoginDetector: ((chunk: string) => boolean) | null;
  /** Set when the login prompt was seen but `handle` wasn't assigned yet
   *  (the prompt can race the spawn call's resolution). */
  shopifyLoginNudgePending: boolean;
  /** Set by the exit watcher when the dev-server process died WITHOUT Ship
   *  Studio asking it to (crash, or an external `kill` — the classic case is
   *  an AI agent in the terminal killing the port or racing its own dev
   *  server against ours, issue #161). Cleared on every (re)spawn. Drives
   *  the Preview pane's "dev server stopped → Restart" affordance. */
  unexpectedExit: DevServerUnexpectedExit | null;
}

/** Identity fence for a server started only to capture a thumbnail. */
interface ThumbnailServerOwner {
  state: ProjectServerState;
  generation: number;
  instanceId: number | null;
  adopted: boolean;
  reservationOwned: boolean;
}

const DEFAULT_PORT = 3000;
const OUTPUT_BUFFER_MAX = 100_000;
const OUTPUT_THROTTLE_MS = 300;

/** Write to a dev-server PTY. Tolerates the Windows fallback handle, whose
 *  minimal IPty stub only implements kill(). Returns true when written. */
function safePtyWrite(handle: DevServerHandle | null, data: string): boolean {
  if (!handle || typeof handle.pty.write !== 'function') return false;
  try {
    handle.pty.write(data);
    return true;
  } catch {
    return false;
  }
}

/** Resize a dev-server PTY (same Windows-stub tolerance as safePtyWrite). */
function safePtyResize(handle: DevServerHandle | null, cols: number, rows: number): void {
  if (!handle || typeof handle.pty.resize !== 'function') return;
  try {
    handle.pty.resize(cols, rows);
  } catch {
    /* PTY already dead — resize is best-effort */
  }
}

function makeState(): ProjectServerState {
  return {
    handle: null,
    devServerCwd: null,
    serverInstanceId: null,
    startGeneration: 0,
    starting: false,
    inFlightStart: null,
    staticStarted: false,
    port: DEFAULT_PORT,
    portKnown: false,
    portAnnounced: false,
    type: 'unknown',
    projectTypeResolved: false,
    customCommand: null,
    packageDevCommand: null,
    outputBuffer: '',
    healthBuffer: '',
    outputVersion: 0,
    healthVersion: 0,
    outputThrottleTimer: null,
    outputPending: false,
    healthThrottleTimer: null,
    healthPending: false,
    suppressed: false,
    needsInstall: null,
    pendingOutputLine: '',
    shopifyLoginDetector: null,
    shopifyLoginNudgePending: false,
    unexpectedExit: null,
  };
}

/* Lines that match this pattern are the dev server logging Ship Studio's
   own liveness probe (a `fetch('/')` every 10s from `usePreviewConnection`).
   Filtering them keeps the visible log focused on real traffic.

   Three shapes covered after ANSI stripping:
     - `GET /` or `HEAD /` followed by whitespace, end-of-line, or `HTTP`
       — Next.js, Vite, Express, etc. Anchored to the start of the line
       (allowing only timestamp / IP / bracket / quote prefix chars) so a
       narrative log line like "Last request was GET / 200" is NOT filtered.
     - `[200] /` or `[304] /` — bracketed-status format used by some custom
       dev-server loggers (seen in Webflow / Astro tooling).
     - `"GET / HTTP/1.1"` — Apache / morgan combined log format. Not anchored
       since the quoted request signature is distinctive enough on its own.

   The path is anchored on `/` followed by whitespace, EOL, `"`, or `HTTP`,
   so real requests like `/api/foo` or `/static/img.png` still pass through. */
export const PROBE_LINE_PATTERN =
  /^[^A-Za-z]*(?:(?:GET|HEAD)\s+\/(?:[\s"]|$|HTTP)|\[(?:200|304)\]\s+\/(?:\s|$))|"(?:GET|HEAD)\s+\/\s+HTTP/i;

export function isProbeLine(line: string): boolean {
  const stripped = stripAnsi(line).trim();
  if (!stripped) return false;
  return PROBE_LINE_PATTERN.test(stripped);
}

/** Split incoming PTY data into complete lines + a trailing partial.
 *  Filters out probe lines and returns the surviving content (with their
 *  newline terminators preserved) plus the new pending fragment. Exported
 *  for unit testing — not consumed elsewhere. */
export function filterProbeChunk(
  pendingLine: string,
  chunk: string
): { kept: string; pending: string } {
  const combined = pendingLine + chunk;
  const lastNewline = combined.lastIndexOf('\n');
  if (lastNewline === -1) {
    // No complete line yet — keep buffering.
    return { kept: '', pending: combined };
  }
  const completeBlock = combined.slice(0, lastNewline + 1);
  const pending = combined.slice(lastNewline + 1);
  // `split('\n')` on a string ending in '\n' yields a trailing '' entry,
  // which becomes the trailing newline when re-joined. Filter probe lines
  // from the populated entries; pass everything else through verbatim.
  const kept = completeBlock
    .split('\n')
    .filter((line, i, arr) => {
      if (i === arr.length - 1 && line === '') return true;
      return !isProbeLine(line);
    })
    .join('\n');
  return { kept, pending };
}

export function useDevServer(currentProjectPath: string | null) {
  // Optional so the hook still works in tests and isolated renders; inside the
  // app it always resolves to the app-root provider.
  const { showToast } = useOptionalToast();
  const statesRef = useRef<Map<string, ProjectServerState>>(new Map());
  const stopPromisesRef = useRef<Map<string, Promise<void>>>(new Map());
  const thumbnailOwnersRef = useRef<Map<string, ThumbnailServerOwner>>(new Map());
  // Last-known capability info per project path. `stopServer` drops a
  // project's live state entirely (by design), but the Preview tab must stay
  // visible while nothing is running — so we keep the detected type and any
  // custom dev command here and fall back to them in the scalar views below.
  const lastKnownRef = useRef<
    Map<
      string,
      {
        type: ProjectType;
        projectTypeResolved: boolean;
        customCommand: string | null;
        packageDevCommand: string | null;
      }
    >
  >(new Map());
  // Sync the ref synchronously during render so handlers that fire between
  // a `setCurrentProject(...)` state update and the next committed render
  // still see the incoming path via the optional `projectPath` argument.
  const currentPathRef = useRef<string | null>(null);
  currentPathRef.current = currentProjectPath;

  const [isRestartingDevServer, setIsRestartingDevServer] = useState(false);

  // Bump on any state change that should cause the "current project" scalars
  // to re-read. Output from non-current projects accumulates silently.
  const [renderKey, setRenderKey] = useState(0);
  const bump = useCallback(() => setRenderKey((v) => v + 1), []);
  const [serverLifecycleVersion, setServerLifecycleVersion] = useState(0);
  const bumpServerLifecycle = useCallback(() => setServerLifecycleVersion((v) => v + 1), []);
  const nextServerInstanceIdRef = useRef(0);
  const markServerStarted = useCallback((s: ProjectServerState) => {
    nextServerInstanceIdRef.current += 1;
    s.serverInstanceId = nextServerInstanceIdRef.current;
  }, []);

  const healthPanelRef = useRef<HealthTabPanelRef>(null);

  const getOrCreateState = useCallback((path: string): ProjectServerState => {
    let s = statesRef.current.get(path);
    if (!s) {
      s = makeState();
      statesRef.current.set(path, s);
    }
    return s;
  }, []);

  const getState = useCallback((path: string | null): ProjectServerState | null => {
    if (!path) return null;
    return statesRef.current.get(path) ?? null;
  }, []);

  // ───────────── Current-project scalar views (backwards-compat API) ─────────────
  // `renderKey` is referenced here so these memos recompute when any mutation
  // bumps it.
  const activeState = useMemo(
    () => getState(currentProjectPath),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- renderKey is the reactivity trigger
    [currentProjectPath, renderKey]
  );

  const devServerPort = activeState?.port ?? DEFAULT_PORT;
  // Null until the current project's port is affirmatively its own (reserved,
  // static-bound, or announced by the server). Consumers that write
  // per-project artifacts (thumbnail capture) must use this and skip on null
  // rather than fall back to the 3000 placeholder.
  const knownDevServerPort = activeState?.portKnown ? activeState.port : null;
  const lastKnown = currentProjectPath ? lastKnownRef.current.get(currentProjectPath) : undefined;
  const projectType = activeState?.type ?? lastKnown?.type ?? 'unknown';
  const projectTypeResolved =
    activeState?.projectTypeResolved ?? lastKnown?.projectTypeResolved ?? false;
  const customDevCommand = activeState?.customCommand ?? lastKnown?.customCommand ?? null;
  // What a `generic` project actually runs: the configured custom command, or
  // else its own package.json `dev` script (issue #1105). Gates the Preview.
  const genericDevCommand =
    customDevCommand ?? activeState?.packageDevCommand ?? lastKnown?.packageDevCommand ?? null;
  const devCommands = useMemo(
    () => ({ custom: customDevCommand, generic: genericDevCommand }),
    [customDevCommand, genericDevCommand]
  );
  const needsInstall = activeState?.needsInstall ?? null;
  const devServerOutputVersion = activeState?.outputVersion ?? 0;
  const healthOutputVersion = activeState?.healthVersion ?? 0;
  const devServerUnexpectedExit = activeState?.unexpectedExit ?? null;

  // Synthetic refs so existing callers that read `devServerOutputRef.current`
  // (and `devServerRef.current` for beforeunload cleanup) keep working without
  // knowing about the map. The `.current` getter reads the latest state each
  // access — safe because callers read on demand, not once and cache.
  const devServerOutputRef = useMemo(
    () => ({
      get current() {
        return currentPathRef.current
          ? (statesRef.current.get(currentPathRef.current)?.outputBuffer ?? '')
          : '';
      },
      set current(_v: string) {
        /* setter kept for type compatibility; buffers are written through
           the output handler and `clearOutputBuffers`. */
      },
    }),
    []
  );

  const healthOutputRef = useMemo(
    () => ({
      get current() {
        return currentPathRef.current
          ? (statesRef.current.get(currentPathRef.current)?.healthBuffer ?? '')
          : '';
      },
      set current(_v: string) {
        /* setter kept for type compatibility */
      },
    }),
    []
  );

  const devServerRef = useMemo(
    () => ({
      get current(): DevServerHandle | null {
        return currentPathRef.current
          ? (statesRef.current.get(currentPathRef.current)?.handle ?? null)
          : null;
      },
      set current(v: DevServerHandle | null) {
        const path = currentPathRef.current;
        if (!path) return;
        const s = getOrCreateState(path);
        s.handle = v;
      },
    }),
    [getOrCreateState]
  );

  // ───────────── Per-project setters for "current project" ─────────────

  // Setters accept an optional `projectPath` so callers can write state for a
  // freshly-selected project before the `currentProjectPath` prop has made it
  // through React's render cycle. Omit the arg to target the current project.
  const setDevServerPort = useCallback(
    (port: number, projectPath?: string) => {
      const path = projectPath ?? currentPathRef.current;
      if (!path) return;
      const s = getOrCreateState(path);
      s.port = port;
      s.portKnown = true;
      s.portAnnounced = false;
      bump();
    },
    [bump, getOrCreateState]
  );

  const setProjectType = useCallback(
    (type: ProjectType, projectPath?: string) => {
      const path = projectPath ?? currentPathRef.current;
      if (!path) return;
      const s = getOrCreateState(path);
      s.type = type;
      s.projectTypeResolved = true;
      bump();
    },
    [bump, getOrCreateState]
  );

  const setCustomDevCommand = useCallback(
    (command: string | null, projectPath?: string) => {
      const path = projectPath ?? currentPathRef.current;
      if (!path) return;
      const s = getOrCreateState(path);
      s.customCommand = command;
      bump();
    },
    [bump, getOrCreateState]
  );

  // ───────────── Output handling ─────────────

  const handleHealthOutput = useCallback(
    (output: string) => {
      // Health output always belongs to the current project (HealthTabPanel
      // is only mounted in the active workspace).
      const path = currentPathRef.current;
      if (!path) return;
      const s = getOrCreateState(path);
      s.healthBuffer += output;
      if (s.healthBuffer.length > OUTPUT_BUFFER_MAX) {
        s.healthBuffer = s.healthBuffer.slice(-OUTPUT_BUFFER_MAX);
      }
      if (!s.healthThrottleTimer) {
        s.healthVersion += 1;
        bump();
        s.healthThrottleTimer = setTimeout(() => {
          s.healthThrottleTimer = null;
          if (s.healthPending) {
            s.healthPending = false;
            s.healthVersion += 1;
            bump();
          }
        }, OUTPUT_THROTTLE_MS);
      } else {
        s.healthPending = true;
      }
    },
    [bump, getOrCreateState]
  );

  // Create an output handler bound to a specific project path. Dev server
  // output from background (pinned) projects accumulates into their buffer
  // without triggering a re-render of the active workspace.
  // Subscribe to the freshly-started dev server's PTY exit event so we can
  // flip `handle` back to null when the server process dies externally
  // (Next.js crash, user `kill`s the port, the child just exits). Without
  // this, `isServerRunning(path)` keeps reporting true, the sidebar shows
  // Dev server · running indefinitely, and the next project open incorrectly
  // decides to "reuse" a dead server. Idempotent — only clears state when
  // the map still points at the same handle we watched.
  const wireExitWatcher = useCallback(
    (projectPath: string, s: ProjectServerState) => {
      const handle = s.handle;
      if (!handle) return;
      try {
        handle.pty.onExit(({ exitCode }) => {
          const current = statesRef.current.get(projectPath);
          if (!current || current.handle !== handle) return;
          logger.warn('[useDevServer] dev server exited', {
            projectPath,
            exitCode: exitCode ?? null,
          });
          current.handle = null;
          current.serverInstanceId = null;
          // Only exits Ship Studio did NOT initiate reach this point:
          // stopServer deletes the map entry and restart paths null the
          // handle before their kill lands, so `current.handle !== handle`
          // filters both out above. Record it so the Preview pane can offer
          // a real process restart instead of a poll-only Retry.
          current.unexpectedExit = { exitCode: exitCode ?? null, at: Date.now() };
          bump();
          bumpServerLifecycle();
        });
      } catch (e) {
        logger.warn('[useDevServer] failed to attach exit watcher', { error: String(e) });
      }
    },
    [bump, bumpServerLifecycle]
  );

  const createOutputHandler = useCallback(
    (projectPath: string) => {
      return (data: string) => {
        const s = statesRef.current.get(projectPath);
        if (!s) return;
        if (s.suppressed) return;
        // `shopify theme dev` blocks on "Press any key to open the login
        // page" — the logs pane is read-only, so press it for the user.
        // Lives here (not on a spawn path) so every way a theme dev server
        // gets wired — fresh start, toolbar restart, custom command, hot
        // session re-attach — is covered.
        if (s.type === 'shopifytheme') {
          s.shopifyLoginDetector ??= createLoginPromptDetector();
          if (s.shopifyLoginDetector(stripAnsi(data))) {
            s.shopifyLoginNudgePending = true;
          }
          if (s.shopifyLoginNudgePending && safePtyWrite(s.handle, '\r')) {
            s.shopifyLoginNudgePending = false;
            logger.info('[DevServer] Shopify login prompt detected; auto-opening browser login');
          }
        }
        const { kept, pending } = filterProbeChunk(s.pendingOutputLine, data);
        s.pendingOutputLine = pending;
        if (!kept) return; // chunk was entirely buffered or entirely filtered
        // Frameworks silently auto-increment when their requested port is
        // taken, so the "Local: http://localhost:XXXX" line in their own
        // output is the ground truth for which port THIS server bound —
        // adopt it over the port we asked for. (Cheap substring pre-filter:
        // every announcement shape contains "local" or "url:".)
        if (/local|url:/i.test(kept)) {
          for (const line of kept.split('\n')) {
            const announced = line ? extractAnnouncedPort(stripAnsi(line)) : null;
            if (announced !== null && (announced !== s.port || !s.portKnown)) {
              logger.info('[DevServer] Adopting port announced by dev server', {
                projectPath,
                announced,
                previous: s.port,
              });
              s.port = announced;
              s.portKnown = true;
              if (projectPath === currentPathRef.current) bump();
            }
            if (announced !== null) s.portAnnounced = true;
          }
        }
        s.outputBuffer += kept;
        if (s.outputBuffer.length > OUTPUT_BUFFER_MAX) {
          s.outputBuffer = s.outputBuffer.slice(-OUTPUT_BUFFER_MAX);
        }
        const isActive = projectPath === currentPathRef.current;
        if (!s.outputThrottleTimer) {
          s.outputVersion += 1;
          if (isActive) bump();
          s.outputThrottleTimer = setTimeout(() => {
            s.outputThrottleTimer = null;
            if (s.outputPending && !s.suppressed) {
              s.outputPending = false;
              s.outputVersion += 1;
              if (projectPath === currentPathRef.current) bump();
            }
          }, OUTPUT_THROTTLE_MS);
        } else {
          s.outputPending = true;
        }
      };
    },
    [bump]
  );

  // Clear the CURRENT project's output buffers (mirrors previous behavior —
  // clearOutputBuffers was only ever called while starting/restarting the
  // active project's server).
  const clearOutputBuffers = useCallback(() => {
    const path = currentPathRef.current;
    if (!path) return;
    const s = getOrCreateState(path);
    s.outputBuffer = '';
    s.healthBuffer = '';
    s.outputVersion = 0;
    s.healthVersion = 0;
    s.pendingOutputLine = '';
    bump();
  }, [bump, getOrCreateState]);

  /** After an install completes, drop the gate so a follow-up startServer
   *  call actually spawns the dev server. */
  const clearNeedsInstall = useCallback(
    (projectPath: string) => {
      const s = statesRef.current.get(projectPath);
      if (!s) return;
      s.needsInstall = null;
      bump();
    },
    [bump]
  );

  // ───────────── Lifecycle ─────────────

  const startServerForProject = useCallback(
    async (
      projectPath: string,
      projectName: string,
      port: number,
      windowLabel: string,
      requireWorkspaceSelection = false,
      resolvedCwd?: string
    ) => {
      const pendingStop = stopPromisesRef.current.get(projectPath);
      if (pendingStop) await pendingStop;
      const s = getOrCreateState(projectPath);
      if (s.starting || s.handle || (s.type === 'statichtml' && s.staticStarted)) {
        const thumbnailOwner = thumbnailOwnersRef.current.get(projectPath);
        if (thumbnailOwner?.state === s && thumbnailOwner.generation === s.startGeneration) {
          thumbnailOwner.adopted = true;
        }
        return s.type;
      }
      const generation = ++s.startGeneration;
      const isCurrentStart = () =>
        statesRef.current.get(projectPath) === s && s.startGeneration === generation;
      s.starting = true;
      s.serverInstanceId = null;
      bumpServerLifecycle();
      // Re-enable output handling for the (possibly new) server on this path.
      s.suppressed = false;
      s.port = port;
      s.portKnown = true;
      s.portAnnounced = false;
      s.projectTypeResolved = false;
      // A fresh spawn supersedes any prior death — clear the record so the
      // Preview pane doesn't keep reporting a stale "process stopped".
      s.unexpectedExit = null;

      // For monorepo projects, dev server / project-type detection should run
      // against the picked workspace subdir. Git/PR ops still use the repo root.
      const cwd =
        resolvedCwd ??
        (requireWorkspaceSelection
          ? await resolveThumbnailDevServerCwd(projectPath)
          : await resolveDevServerCwd(projectPath));
      if (!isCurrentStart()) return s.type;
      s.devServerCwd = cwd;
      if (cwd !== projectPath) {
        logger.info('[OpenProject] Using workspace subpath as dev server cwd', {
          projectPath,
          cwd,
        });
      }

      // Detect project type FIRST so `isWebProject` is correct even when we
      // defer the dev server (the Preview pane gates on projectType ∉ {generic,
      // unknown} and the install CTA renders inside the Preview pane).
      let detectedType: ProjectType = 'unknown';
      try {
        detectedType = await detectProjectType(projectPath);
      } catch {
        logger.warn('[OpenProject] Failed to detect project type, defaulting to unknown');
      }
      if (!isCurrentStart()) return s.type;

      // A plain static site that carries a root `package.json` only for build
      // tooling (PostCSS, autoprefixer, a CSS minifier) is detected as `generic`
      // and would start no server; a site whose HTML lives somewhere detection
      // doesn't look is `unknown`. The user can opt into static serving via
      // `.shipstudio/project.json` → `force_static_serve`; when set, treat it as
      // a static-HTML project so it serves over the static server and the
      // Preview pane renders (it gates out `generic`/`unknown`). Never applied
      // to detected web frameworks — the override exists only for the two
      // "no server would start" outcomes.
      let forceStatic = false;
      try {
        forceStatic = await getForceStaticServe(projectPath);
      } catch {
        /* default: respect detection */
      }
      if (!isCurrentStart()) return s.type;
      if (forceStatic && (detectedType === 'generic' || detectedType === 'unknown')) {
        logger.info('[OpenProject] force_static_serve set; serving as static HTML', {
          projectPath,
          detectedType,
        });
        detectedType = 'statichtml';
      }

      s.type = detectedType;
      s.projectTypeResolved = true;
      bump();

      // Now verify `node_modules` exists. If not, the dev server would fail
      // with "Cannot find module 'next'" — surface a Preview-pane install CTA
      // instead. Cleared by `clearNeedsInstall` after install succeeds.
      // Shopify themes are exempt: `shopify theme dev` needs no npm install,
      // and a theme's optional package.json (Tailwind tooling, or one an
      // agent added) must not block the preview behind an install gate.
      // Whether the project has a package.json at all — a framework detected
      // via its config file alone can't run a dev script (issue #593).
      // null = unknown (dependency check failed or was exempt).
      let hasPackageJson: boolean | null = null;
      // Same, but at the resolved dev-server cwd (workspace subpath for
      // monorepos). The root-OR-workspace flag above is right for install
      // gating but wrong for "will the dev spawn at cwd find a package.json"
      // (issue #656).
      let cwdHasPackageJson: boolean | null = null;
      try {
        // Shopify themes and force-static projects don't need an npm install to
        // preview: the theme runs via `shopify theme dev`, and a force-static
        // site is served straight off disk regardless of its build tooling.
        const depStatus =
          detectedType === 'shopifytheme' || forceStatic
            ? { installed: true, hasPackageJson: false, workspaceHasPackageJson: false }
            : await checkDependenciesInstalled(projectPath);
        if (!isCurrentStart()) return s.type;
        if (detectedType !== 'shopifytheme' && !forceStatic) {
          hasPackageJson = depStatus.hasPackageJson;
          // Older backends predate the field; keep null (= unknown) then.
          cwdHasPackageJson = depStatus.workspaceHasPackageJson ?? null;
        }
        if (!depStatus.installed && depStatus.hasPackageJson) {
          const packageManager = await detectPackageManager(projectPath).catch((err) => {
            logger.warn(
              '[OpenProject] detectPackageManager failed; falling back to npm. This will be wrong for pnpm/yarn projects.',
              { error: formatCommandError(asCommandError(err)) }
            );
            return 'npm';
          });
          if (!isCurrentStart()) return s.type;
          s.needsInstall = { packageManager };
          bump();
          logger.info('[OpenProject] Dependencies missing; deferring dev server', {
            projectPath,
            packageManager,
            projectType: detectedType,
          });
          s.starting = false;
          s.inFlightStart = null;
          // The sidebar row is memoized on the lifecycle version; without
          // this bump it keeps showing "starting" next to the install CTA.
          bumpServerLifecycle();
          return detectedType;
        }
      } catch (err) {
        logger.warn('[OpenProject] Dependency check failed; attempting dev server anyway', {
          error: formatCommandError(asCommandError(err)),
        });
      }
      s.needsInstall = null;

      logger.info(`[OpenProject] Detected project type: ${detectedType}`);

      if (detectedType === 'generic') {
        // A configured custom command wins; otherwise run the package.json's
        // own `dev` script (a pnpm/Turborepo root's `turbo run dev`, issue
        // #1105). A generic project with neither (script collections, Rust
        // CLIs, …) still starts nothing and keeps the Preview hidden.
        const { custom, packageScript } = await getGenericDevCommand(projectPath, cwd);
        if (!isCurrentStart()) return s.type;
        s.customCommand = custom;
        s.packageDevCommand = packageScript;
        const cmd = custom ?? packageScript;
        bump();

        if (cmd) {
          try {
            s.outputBuffer = '';
            s.healthBuffer = '';
            s.outputVersion = 0;
            s.healthVersion = 0;
            bump();
            void trackEvent('dev_server_started', {
              project_type: 'generic',
              port,
              project_name: projectName,
              $screen_name: 'Workspace',
            });
            const startPromise = startDevServer(
              cwd,
              port,
              windowLabel,
              createOutputHandler(projectPath),
              cmd
            );
            const startTask = startPromise.then(async (handle) => {
              if (!isCurrentStart()) {
                await handle.stop().catch(() => undefined);
                return null;
              }
              s.handle = handle;
              markServerStarted(s);
              wireExitWatcher(projectPath, s);
              return handle;
            });
            s.inFlightStart = startTask;
            const handle = await startTask;
            if (!handle) return s.type;
            s.inFlightStart = null;
            bumpServerLifecycle();
            logger.info('[OpenProject] Generic project dev server started', {
              command: cmd,
              source: custom ? 'custom' : 'package.json dev script',
            });
          } catch (error) {
            logger.error('Failed to start custom dev server for generic project', { error });
          }
        } else {
          logger.info(
            '[OpenProject] Generic project detected, no custom dev command or dev script'
          );
        }
      } else if (detectedType === 'statichtml') {
        try {
          const startPromise = startStaticServer(windowLabel, projectPath, cwd);
          const startTask = startPromise.then(async (staticPort) => {
            if (!isCurrentStart()) {
              await stopStaticServer(windowLabel, projectPath).catch(() => undefined);
              return null;
            }
            return staticPort;
          });
          s.inFlightStart = startTask;
          const staticPort = await startTask;
          if (staticPort === null) return s.type;
          s.inFlightStart = null;
          s.staticStarted = true;
          markServerStarted(s);
          s.port = staticPort;
          s.portKnown = true;
          bump();
          void trackEvent('dev_server_started', {
            project_type: 'statichtml',
            port: staticPort,
            project_name: projectName,
            $screen_name: 'Workspace',
          });
          bumpServerLifecycle();
          logger.info(`[OpenProject] Static server started on port ${staticPort}`);
        } catch (error) {
          logger.error('Failed to start static server', { error });
        }
      } else if (isMobileProjectType(detectedType)) {
        // Native mobile apps (React Native / Expo, Flutter) aren't served over
        // a local web port, so there's no web dev server to start. The user
        // runs `expo start` / `flutter run` in the terminal; the (forthcoming)
        // device-mirror preview attaches to the booted simulator/emulator.
        // See docs/internal/mobile-app-preview-plan.md.
        logger.info('[OpenProject] Native mobile project detected; skipping web dev server', {
          projectPath,
          projectType: detectedType,
        });
      } else if (detectedType === 'shopifytheme') {
        // Shopify themes render through `shopify theme dev`, which needs a
        // connected store. Without one we defer — the preview pane shows the
        // ShopifySetup gate, which connects a store and restarts the server.
        let store: string | null = null;
        try {
          store = await getShopifyStore(projectPath);
        } catch {
          /* not connected yet */
        }
        if (!isCurrentStart()) return s.type;
        if (store) {
          try {
            s.outputBuffer = '';
            s.healthBuffer = '';
            s.outputVersion = 0;
            s.healthVersion = 0;
            bump();
            void trackEvent('dev_server_started', {
              project_type: 'shopifytheme',
              port,
              project_name: projectName,
              $screen_name: 'Workspace',
            });
            // Fresh run — allow the login auto-answer (see createOutputHandler)
            // to fire once for this spawn.
            s.shopifyLoginDetector = null;
            s.shopifyLoginNudgePending = false;
            // Reap prompt-stuck leftovers first: they hold a dev session that
            // would make this run stall on a "proceed?" confirm.
            await killStaleThemeDev(store).catch(() => undefined);
            if (!isCurrentStart()) return s.type;
            const startPromise = startDevServer(
              cwd,
              port,
              windowLabel,
              createOutputHandler(projectPath),
              shopifyThemeDevCommand(store, port)
            );
            const startTask = startPromise.then(async (handle) => {
              if (!isCurrentStart()) {
                await handle.stop().catch(() => undefined);
                return null;
              }
              s.handle = handle;
              markServerStarted(s);
              wireExitWatcher(projectPath, s);
              return handle;
            });
            s.inFlightStart = startTask;
            const handle = await startTask;
            if (!handle) return s.type;
            s.inFlightStart = null;
            bumpServerLifecycle();
            logger.info('[OpenProject] Shopify theme dev server started', { store, port });
          } catch (error) {
            logger.error('Failed to start Shopify theme dev server', { error });
          }
        } else {
          logger.info(
            '[OpenProject] Shopify theme detected, no store connected; deferring dev server',
            { projectPath }
          );
        }
      } else if (detectedType === 'unknown') {
        // No framework config, no package.json, no HTML — Ship Studio doesn't
        // know how to preview this project. Spawning `npm run dev` anyway just
        // produced a doomed spawn plus a spurious package.json read error in
        // telemetry (issue #330).
        logger.info('[OpenProject] Unknown project type; skipping dev server', {
          projectPath,
        });
      } else if (hasPackageJson === false && cwd === projectPath) {
        // A framework detected from its config file alone (next.config.js /
        // vite.config.ts / …) with no package.json: there's no dev script to
        // run, so spawning `npm run dev` is doomed and produced a spurious
        // "File not found: package.json" error in telemetry (issue #593).
        // Mirrors the `unknown`-type skip above.
        logger.info(
          '[OpenProject] Framework config found but no package.json; skipping dev server',
          { projectPath, projectType: detectedType }
        );
      } else if (cwdHasPackageJson === false && cwd !== projectPath) {
        // Monorepo workspace subpath without its own package.json: the
        // root-OR-workspace hasPackageJson flag can be true (the repo root has
        // one), but the dev server spawns at the subpath, where the
        // package.json read is doomed — this produced the same spurious
        // "File not found: package.json" error plus a doomed `npm run dev` at
        // the subpath (issue #656, the case #593 intentionally exempted).
        logger.info('[OpenProject] Workspace subpath has no package.json; skipping dev server', {
          projectPath,
          cwd,
          projectType: detectedType,
        });
      } else {
        try {
          s.outputBuffer = '';
          s.healthBuffer = '';
          s.outputVersion = 0;
          s.healthVersion = 0;
          bump();
          void trackEvent('dev_server_started', {
            project_type: detectedType,
            port,
            project_name: projectName,
            $screen_name: 'Workspace',
          });
          const startPromise = startDevServer(
            cwd,
            port,
            windowLabel,
            createOutputHandler(projectPath)
          );
          const startTask = startPromise.then(async (handle) => {
            if (!isCurrentStart()) {
              await handle.stop().catch(() => undefined);
              return null;
            }
            s.handle = handle;
            markServerStarted(s);
            wireExitWatcher(projectPath, s);
            return handle;
          });
          s.inFlightStart = startTask;
          const handle = await startTask;
          if (!handle) return s.type;
          s.inFlightStart = null;
          bumpServerLifecycle();
        } catch (error) {
          logger.error('Failed to start dev server', { error });
        }
      }

      // Warn when we start hoarding hot dev servers. Slice 5 will add a hard cap.
      if (statesRef.current.size > 3) {
        logger.warn(`[OpenProject] ${statesRef.current.size} dev servers alive`, {
          paths: Array.from(statesRef.current.keys()),
        });
      }

      if (isCurrentStart()) {
        s.starting = false;
        s.inFlightStart = null;
        bumpServerLifecycle();
      }
      return detectedType;
    },
    [
      bump,
      bumpServerLifecycle,
      createOutputHandler,
      getOrCreateState,
      markServerStarted,
      wireExitWatcher,
    ]
  );

  // Stop the dev/static server for a specific project (or the current project
  // if no path given). Safe to call when nothing is running.
  const stopServer = useCallback(
    (projectPath?: string): Promise<void> => {
      const targetPath = projectPath ?? currentPathRef.current;
      if (!targetPath) return Promise.resolve();
      const existingStop = stopPromisesRef.current.get(targetPath);
      if (existingStop) return existingStop;
      const s = statesRef.current.get(targetPath);
      if (!s) return Promise.resolve();
      const thumbnailOwner = thumbnailOwnersRef.current.get(targetPath);
      const ownsTemporaryReservation =
        thumbnailOwner?.state === s && thumbnailOwner.reservationOwned && !thumbnailOwner.adopted;

      // Invalidate pending detection/spawn work synchronously. A restart for
      // this path waits on the stop promise below, so it cannot race teardown.
      s.startGeneration += 1;
      s.starting = false;
      const inFlightStart = s.inFlightStart;
      s.inFlightStart = null;
      const handleToStop = s.handle;
      s.handle = null;
      s.serverInstanceId = null;
      s.staticStarted = false;

      // Suppress output BEFORE stopping — prevents leaked PTY onData listeners
      // from appending to a buffer that consumers think is "cleared."
      s.suppressed = true;

      if (s.outputThrottleTimer) {
        clearTimeout(s.outputThrottleTimer);
        s.outputThrottleTimer = null;
      }
      s.outputPending = false;
      if (s.healthThrottleTimer) {
        clearTimeout(s.healthThrottleTimer);
        s.healthThrottleTimer = null;
      }
      s.healthPending = false;

      const stopPromise = (async () => {
        // The pending start observes the invalidated generation and stops a
        // process it created. Wait for that cleanup before releasing this path.
        await Promise.resolve(inFlightStart).catch(() => undefined);
        if (handleToStop) {
          try {
            await handleToStop.stop();
          } catch (e) {
            logger.warn('[stopServer] handle.stop threw', { error: String(e), path: targetPath });
          }
        }

        try {
          await stopStaticServer(getWindowLabel(), targetPath);
        } catch {
          /* not started / already stopped */
        }
        try {
          await invoke('stop_preview_proxy', {
            windowLabel: getWindowLabel(),
            projectPath: targetPath,
          });
        } catch {
          /* no preview proxy for this project */
        }

        lastKnownRef.current.set(targetPath, {
          type: s.type,
          projectTypeResolved: s.projectTypeResolved,
          customCommand: s.customCommand,
          packageDevCommand: s.packageDevCommand,
        });
        if (statesRef.current.get(targetPath) === s) statesRef.current.delete(targetPath);
        if (
          thumbnailOwner?.state === s &&
          thumbnailOwnersRef.current.get(targetPath) === thumbnailOwner &&
          !statesRef.current.has(targetPath)
        ) {
          if (ownsTemporaryReservation) {
            await releaseReservedPort(targetPath).catch(() => {
              // Temporary thumbnail reservations are best-effort cleanup.
            });
          }
          if (thumbnailOwnersRef.current.get(targetPath) === thumbnailOwner) {
            thumbnailOwnersRef.current.delete(targetPath);
          }
        }
        bumpServerLifecycle();
        bump();
      })();
      stopPromisesRef.current.set(targetPath, stopPromise);
      void stopPromise.finally(() => {
        if (stopPromisesRef.current.get(targetPath) === stopPromise) {
          stopPromisesRef.current.delete(targetPath);
        }
      });
      return stopPromise;
    },
    [bump, bumpServerLifecycle]
  );

  /** Start or reuse a project server for a background capture, then clean up
   *  only a server this call started and that the user did not adopt. */
  const withThumbnailServer = useCallback(
    async (
      projectPath: string,
      projectName: string,
      capture: (port: number) => Promise<void>
    ): Promise<void> => {
      let owner: ThumbnailServerOwner | null = null;
      let createdReservation = false;
      try {
        const deadline = Date.now() + THUMBNAIL_SERVER_READY_TIMEOUT_MS;
        const remaining = () => Math.max(1, deadline - Date.now());
        const pendingStop = stopPromisesRef.current.get(projectPath);
        if (pendingStop) {
          await withTimeout(pendingStop, remaining(), 'Thumbnail server lifecycle');
        }
        let state = statesRef.current.get(projectPath) ?? null;
        let thumbnailCwd: string | undefined;
        const isManagedOrStarting = (candidate: ProjectServerState | null) =>
          !!candidate &&
          (candidate.starting ||
            candidate.handle !== null ||
            (candidate.type === 'statichtml' && candidate.staticStarted));

        if (!isManagedOrStarting(state)) {
          // Resolve the workspace before reserving a port or starting anything.
          // A thumbnail must never silently serve a monorepo's root when the
          // user has not chosen a workspace.
          thumbnailCwd = await withTimeout(
            resolveThumbnailDevServerCwd(projectPath),
            remaining(),
            'Thumbnail workspace lookup'
          );

          let preferredPort = preferredPortForProject(projectPath);
          try {
            const configuredPort = await withTimeout(
              getDevServerPort(projectPath),
              Math.min(2_000, remaining()),
              'Thumbnail port lookup'
            );
            if (configuredPort && configuredPort >= 1 && configuredPort <= 65535) {
              preferredPort = configuredPort;
            }
          } catch {
            // Metadata may not exist yet; use the project's deterministic port.
          }

          const windowLabel = getWindowLabel();
          const detectedType = await withTimeout(
            detectProjectType(projectPath),
            remaining(),
            'Thumbnail project type lookup'
          ).catch(() => 'unknown' as ProjectType);
          let forceStatic = false;
          try {
            forceStatic = await withTimeout(
              getForceStaticServe(projectPath),
              remaining(),
              'Thumbnail static-serve lookup'
            );
          } catch {
            if (Date.now() >= deadline) {
              throw new Error('Thumbnail static-serve lookup timed out');
            }
          }
          const staticCapture =
            detectedType === 'statichtml' ||
            (forceStatic && (detectedType === 'generic' || detectedType === 'unknown'));
          let port = preferredPort;
          if (!staticCapture) {
            const reservedPort = await withTimeout(
              invoke<number | null>('get_reserved_port_for_window', {
                windowLabel,
                projectPath,
              }),
              Math.min(2_000, remaining()),
              'Thumbnail port lookup'
            );
            if (reservedPort !== null) {
              port = reservedPort;
            } else {
              const reservationPromise = findAndReservePortWithOwnership(
                projectPath,
                preferredPort
              );
              let reservation;
              try {
                reservation = await withTimeout(
                  reservationPromise,
                  remaining(),
                  'Thumbnail port reservation'
                );
              } catch (error) {
                // withTimeout does not cancel the IPC call. If a new
                // reservation arrives later, release only that exact port
                // and only while no managed startup has taken ownership.
                void reservationPromise
                  .then(async (lateReservation) => {
                    if (!lateReservation.newly_reserved) return;
                    const current = statesRef.current.get(projectPath);
                    if (current && (current.starting || current.handle || current.staticStarted)) {
                      return;
                    }
                    await releaseReservedPortIfMatches(projectPath, lateReservation.port).catch(
                      () => undefined
                    );
                  })
                  .catch(() => undefined);
                throw error;
              }
              port = reservation.port;
              createdReservation = reservation.newly_reserved;
            }
          }
          const stopAfterReservation = stopPromisesRef.current.get(projectPath);
          if (stopAfterReservation) {
            await withTimeout(stopAfterReservation, remaining(), 'Thumbnail server lifecycle');
          }
          state = statesRef.current.get(projectPath) ?? null;

          if (!isManagedOrStarting(state)) {
            setDevServerPort(port, projectPath);
            const startPromise = startServerForProject(
              projectPath,
              projectName,
              port,
              windowLabel,
              true,
              thumbnailCwd
            );
            state = statesRef.current.get(projectPath) ?? null;
            if (!state) throw new Error('Dev server state was not created');

            owner = {
              state,
              generation: state.startGeneration,
              instanceId: null,
              adopted: false,
              reservationOwned: createdReservation,
            };
            thumbnailOwnersRef.current.set(projectPath, owner);
            void startPromise.catch((error) => {
              logger.warn('[Thumbnail] Dev server startup failed', {
                projectPath,
                error: formatCommandError(asCommandError(error)),
              });
            });
          }
        }

        if (!state) throw new Error('No tracked dev server is available for thumbnail capture');
        const generation = state.startGeneration;
        let instanceId = state.serverInstanceId;

        while (Date.now() < deadline) {
          const current = statesRef.current.get(projectPath);
          if (current !== state || current.startGeneration !== generation) {
            throw new Error('Dev server changed while preparing a thumbnail');
          }

          if (current.serverInstanceId !== null) {
            if (instanceId !== null && current.serverInstanceId !== instanceId) {
              throw new Error('Dev server instance changed while preparing a thumbnail');
            }
            instanceId = current.serverInstanceId;
            if (owner) owner.instanceId = instanceId;
          } else if (instanceId !== null && !current.starting) {
            throw new Error('Dev server stopped while preparing a thumbnail');
          }

          const running =
            current.handle !== null || (current.type === 'statichtml' && current.staticStarted);
          if (!current.starting && !running) {
            throw new Error('Project lifecycle did not start a web dev server');
          }
          if (current.starting || !current.portKnown) {
            await new Promise((resolve) => setTimeout(resolve, THUMBNAIL_SERVER_POLL_INTERVAL_MS));
            continue;
          }

          const port = current.port;
          const controller = new AbortController();
          const probeTimeout = Math.min(THUMBNAIL_SERVER_PROBE_TIMEOUT_MS, deadline - Date.now());
          let probeSucceeded = false;
          try {
            await withTimeout(
              fetch(`http://localhost:${port}/`, {
                mode: 'no-cors',
                signal: controller.signal,
              }),
              probeTimeout,
              'Thumbnail server readiness probe'
            );
            probeSucceeded = true;
          } catch {
            controller.abort();
          }

          const afterProbe = statesRef.current.get(projectPath);
          let processOwnedListener = false;
          if (
            probeSucceeded &&
            afterProbe === state &&
            afterProbe.type === 'generic' &&
            !afterProbe.portAnnounced &&
            (afterProbe.customCommand !== null || afterProbe.packageDevCommand !== null)
          ) {
            processOwnedListener = await withTimeout(
              invoke<boolean>('project_pty_owns_listener', {
                windowLabel: getWindowLabel(),
                projectPath: afterProbe.devServerCwd ?? projectPath,
                port,
              }),
              remaining(),
              'Thumbnail listener ownership check'
            ).catch(() => false);
          }
          if (
            Date.now() < deadline &&
            statesRef.current.get(projectPath) === state &&
            probeSucceeded &&
            afterProbe === state &&
            afterProbe.startGeneration === generation &&
            afterProbe.serverInstanceId === instanceId &&
            afterProbe.portKnown &&
            afterProbe.port === port &&
            (afterProbe.handle !== null ||
              (afterProbe.type === 'statichtml' && afterProbe.staticStarted)) &&
            (afterProbe.staticStarted || afterProbe.portAnnounced || processOwnedListener)
          ) {
            await capture(port);
            return;
          }

          await new Promise((resolve) => setTimeout(resolve, THUMBNAIL_SERVER_POLL_INTERVAL_MS));
        }

        throw new Error(
          `Dev server did not become ready for thumbnail capture within ${THUMBNAIL_SERVER_READY_TIMEOUT_MS}ms`
        );
      } finally {
        if (owner && thumbnailOwnersRef.current.get(projectPath) === owner) {
          const current = statesRef.current.get(projectPath);
          const stillOwned =
            !owner.adopted &&
            current === owner.state &&
            current.startGeneration === owner.generation;
          if (stillOwned && current) {
            const hasServerResource =
              current.handle !== null || current.staticStarted || current.inFlightStart !== null;
            if (hasServerResource) {
              await withTimeoutFallback(stopServer(projectPath), 5_000, undefined).catch(() => {
                /* The stop continues in the background and retains its lifecycle lock. */
              });
            } else {
              // Invalidate detection/configuration work that has not spawned
              // anything yet. Avoid a path-wide stop command in this case: it
              // could affect a server this operation never created.
              current.startGeneration += 1;
              current.starting = false;
              current.serverInstanceId = null;
              current.suppressed = true;
              if (statesRef.current.get(projectPath) === current) {
                lastKnownRef.current.set(projectPath, {
                  type: current.type,
                  projectTypeResolved: current.projectTypeResolved,
                  customCommand: current.customCommand,
                  packageDevCommand: current.packageDevCommand,
                });
                statesRef.current.delete(projectPath);
              }
              bumpServerLifecycle();
              bump();
              if (owner.reservationOwned && !owner.adopted) {
                await releaseReservedPort(projectPath).catch(() => {
                  // Temporary thumbnail reservations are best-effort cleanup.
                });
              }
              if (thumbnailOwnersRef.current.get(projectPath) === owner) {
                thumbnailOwnersRef.current.delete(projectPath);
              }
            }
          } else {
            // stopServer owns teardown and reservation release once it has
            // entered its lifecycle lock. Keep the ownership record available
            // until that (possibly slow) stop actually completes.
            if (
              !stopPromisesRef.current.has(projectPath) &&
              thumbnailOwnersRef.current.get(projectPath) === owner
            ) {
              thumbnailOwnersRef.current.delete(projectPath);
            }
          }
        } else if (createdReservation && !owner) {
          // Reservation succeeded, but setup failed before a temporary server
          // owner could be recorded. Do not release a reservation now used by
          // a managed server.
          const current = statesRef.current.get(projectPath);
          if (!current || (!current.handle && !current.staticStarted && !current.starting)) {
            await releaseReservedPort(projectPath).catch(() => undefined);
          }
        }
      }
    },
    [bump, bumpServerLifecycle, setDevServerPort, startServerForProject, stopServer]
  );

  // Stop every running dev/static server except the one currently visible in
  // Preview. Used when background persistence is disabled.
  const stopAllServersExcept = useCallback(
    async (projectPathToKeep: string | null) => {
      const paths = Array.from(statesRef.current.keys()).filter((path) => {
        if (path === projectPathToKeep) return false;
        const state = statesRef.current.get(path);
        const owner = thumbnailOwnersRef.current.get(path);
        const isUnadoptedThumbnailOwner =
          !!state &&
          owner?.state === state &&
          owner.generation === state.startGeneration &&
          !owner.adopted;
        return !isUnadoptedThumbnailOwner;
      });
      await Promise.allSettled(paths.map((path) => stopServer(path)));
    },
    [stopServer]
  );

  // Stop every running dev/static server. Used by beforeunload so no PTYs
  // leak when the window closes with multiple hot projects.
  const stopAllServers = useCallback(async () => {
    const paths = Array.from(statesRef.current.keys());
    await Promise.allSettled(paths.map((p) => stopServer(p)));
  }, [stopServer]);

  // Whether a dev server is currently tracked for the given project. Used by
  // `useProjectLifecycle` to decide whether to skip the cleanup + restart
  // pipeline on re-entering a pinned project whose server is still alive.
  const isServerRunning = useCallback((projectPath: string): boolean => {
    const s = statesRef.current.get(projectPath);
    // Static servers are backend-owned rather than PTY-backed. Their project
    // state and known port are the frontend's live handle until explicit stop.
    return !!s && (s.handle !== null || (s.type === 'statichtml' && s.staticStarted));
  }, []);

  const getProjectDevServerSnapshot = useCallback(
    (projectPath: string): ProjectDevServerSnapshot => {
      const s = statesRef.current.get(projectPath);
      if (!s) return { status: 'not-running', address: null, instanceId: null };

      const isRunning = s.handle !== null || (s.type === 'statichtml' && s.staticStarted);
      return {
        status: s.starting
          ? 'starting'
          : isRunning
            ? 'ready'
            : s.unexpectedExit
              ? 'stopped'
              : 'not-running',
        address: s.portKnown ? `localhost:${s.port}` : null,
        instanceId: isRunning ? s.serverInstanceId : null,
      };
    },
    []
  );

  const isServerStarting = useCallback(
    (projectPath: string): boolean => statesRef.current.get(projectPath)?.starting ?? false,
    []
  );

  // Adoption is an explicit lifecycle action. Status reads remain pure so a
  // render or Cmd+K availability check cannot keep a temporary server alive.
  const adoptServerForProject = useCallback((projectPath: string): void => {
    const state = statesRef.current.get(projectPath);
    const owner = thumbnailOwnersRef.current.get(projectPath);
    if (state && owner?.state === state && owner.generation === state.startGeneration) {
      owner.adopted = true;
    }
  }, []);

  // Read-only accessor for the tracked project type of any project, current
  // or not. Returns 'unknown' when the project has no state.
  const getProjectType = useCallback(
    (projectPath: string): ProjectType => statesRef.current.get(projectPath)?.type ?? 'unknown',
    []
  );

  // ───────────── Restart ─────────────

  const handleRestartDevServer = useCallback(
    async (projectPath: string, portOverride?: number) => {
      setIsRestartingDevServer(true);
      await stopPromisesRef.current.get(projectPath);
      const s = getOrCreateState(projectPath);
      if (s.starting) {
        setIsRestartingDevServer(false);
        return;
      }
      const generation = ++s.startGeneration;
      const isCurrentRestart = () =>
        statesRef.current.get(projectPath) === s && s.startGeneration === generation;
      s.starting = true;
      s.serverInstanceId = null;
      bumpServerLifecycle();
      const effectivePort = portOverride ?? s.port ?? DEFAULT_PORT;

      const cwd = await resolveDevServerCwd(projectPath);
      if (!isCurrentRestart()) {
        setIsRestartingDevServer(false);
        return;
      }

      const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      const stopAndRestart = async (customCmd?: string) => {
        if (s.handle) {
          const handle = s.handle;
          s.handle = null;
          s.serverInstanceId = null;
          try {
            await withTimeoutFallback(handle.stop(), 5000, undefined);
          } catch (e) {
            logger.warn('Error stopping dev server, continuing with restart', { error: e });
          }
          if (!isCurrentRestart()) return;
        }
        s.unexpectedExit = null;
        s.outputBuffer = '';
        s.healthBuffer = '';
        s.outputVersion = 0;
        s.healthVersion = 0;
        s.portAnnounced = false;
        bump();
        await delay(500);
        if (!isCurrentRestart()) return;
        const spawn = startDevServer(
          cwd,
          effectivePort,
          getWindowLabel(),
          createOutputHandler(projectPath),
          customCmd
        );
        const startPromise = withTimeoutFallback(
          spawn,
          RESTART_SPAWN_TIMEOUT_MS,
          null as unknown as DevServerHandle
        );
        const startTask = Promise.resolve(startPromise).then(async (handle) => {
          if (!handle) {
            // Timed out — but the spawn is still going. If it finishes after
            // all, nothing holds its handle: the server would run on, holding
            // the port, under a preview that says it's stopped and a Stop
            // button that can't reach it (issue #906). Stop it when it lands.
            void Promise.resolve(spawn)
              .then((late) => late?.stop())
              .catch(() => undefined);
            return null;
          }
          if (!isCurrentRestart()) {
            await handle.stop().catch(() => undefined);
            return null;
          }
          s.handle = handle;
          markServerStarted(s);
          s.port = effectivePort;
          s.portKnown = true;
          wireExitWatcher(projectPath, s);
          return handle;
        });
        s.inFlightStart = startTask;
        const handle = await startTask;
        if (!isCurrentRestart()) return;
        s.inFlightStart = null;
        if (!handle) {
          // Say so. The only trace this left was a context-free log line, so
          // the restart button finished, the preview stayed dark, and nothing
          // told the user why (issue #906).
          logger.error('[DevServer] Restart failed: the dev server did not start in time', {
            projectPath,
            port: effectivePort,
            timeoutMs: RESTART_SPAWN_TIMEOUT_MS,
          });
          showToast(
            `The dev server didn't come back within ${Math.round(
              RESTART_SPAWN_TIMEOUT_MS / 1000
            )}s. Try restarting it again, or check the dev-server logs.`,
            'error'
          );
        } else {
          bumpServerLifecycle();
        }
      };

      try {
        if (s.type === 'generic') {
          const genericCmd = s.customCommand ?? s.packageDevCommand;
          if (!genericCmd) return;
          await stopAndRestart(genericCmd);
        } else if (s.type === 'shopifytheme') {
          // Themes restart through `shopify theme dev`, never the package.json
          // fallback (`npm run dev` is meaningless in a theme repo). No store
          // connected → nothing to restart; the preview gate handles connect.
          let store: string | null = null;
          try {
            store = await getShopifyStore(projectPath);
          } catch {
            /* not connected yet */
          }
          if (!isCurrentRestart()) return;
          if (!store) {
            logger.warn('[DevServer] Restart skipped: Shopify theme has no connected store');
            return;
          }
          try {
            await withTimeoutFallback(
              invoke('kill_port', { port: effectivePort }),
              5000,
              undefined
            );
          } catch {
            /* Ignore if nothing to kill */
          }
          if (!isCurrentRestart()) return;
          // Reap prompt-stuck leftovers (they never bind the port, so
          // kill_port can't see them, and their stale dev session makes the
          // new run stall on a "proceed?" confirm).
          await killStaleThemeDev(store).catch(() => undefined);
          if (!isCurrentRestart()) return;
          s.shopifyLoginDetector = null;
          s.shopifyLoginNudgePending = false;
          await stopAndRestart(shopifyThemeDevCommand(store, effectivePort));
        } else if (s.type === 'statichtml') {
          const windowLabel = getWindowLabel();
          try {
            await stopStaticServer(windowLabel, projectPath);
          } catch {
            /* Ignore */
          }
          s.staticStarted = false;
          if (!isCurrentRestart()) return;
          await delay(300);
          if (!isCurrentRestart()) return;
          const startPromise = startStaticServer(windowLabel, projectPath, cwd);
          const startTask = startPromise.then(async (newPort) => {
            if (!isCurrentRestart()) {
              await stopStaticServer(windowLabel, projectPath).catch(() => undefined);
              return null;
            }
            return newPort;
          });
          s.inFlightStart = startTask;
          const newPort = await startTask;
          if (newPort === null || !isCurrentRestart()) return;
          s.inFlightStart = null;
          s.staticStarted = true;
          markServerStarted(s);
          s.port = newPort;
          s.portKnown = true;
          bump();
          bumpServerLifecycle();
        } else {
          try {
            await withTimeoutFallback(
              invoke('kill_port', { port: effectivePort }),
              5000,
              undefined
            );
          } catch {
            /* Ignore if nothing to kill */
          }
          if (!isCurrentRestart()) return;
          try {
            await withTimeoutFallback(
              invoke('clear_project_cache', { projectPath }),
              10000,
              undefined
            );
          } catch {
            /* Non-critical */
          }
          if (!isCurrentRestart()) return;
          await stopAndRestart();
        }
        void trackEvent('dev_server_restarted', {
          project_type: s.type,
          $screen_name: 'Workspace',
        });
      } catch (error) {
        logger.error('Failed to restart dev server', {
          error: formatCommandError(asCommandError(error)),
        });
      } finally {
        if (isCurrentRestart()) {
          s.starting = false;
          s.inFlightStart = null;
          bumpServerLifecycle();
        }
        setIsRestartingDevServer(false);
      }
    },
    [
      bump,
      bumpServerLifecycle,
      createOutputHandler,
      getOrCreateState,
      markServerStarted,
      wireExitWatcher,
      showToast,
    ]
  );

  /** Type into the current project's dev-server PTY — lets the user answer
   *  interactive CLI prompts (Shopify store password, y/n confirms) right in
   *  the logs pane instead of dead-ending on a read-only view. */
  const writeToDevServer = useCallback(
    (data: string) => {
      safePtyWrite(getState(currentPathRef.current)?.handle ?? null, data);
    },
    [getState]
  );

  /** Keep the dev-server PTY's size in sync with the logs terminal so
   *  interactive prompts render at the visible width. */
  const resizeDevServer = useCallback(
    (cols: number, rows: number) => {
      safePtyResize(getState(currentPathRef.current)?.handle ?? null, cols, rows);
    },
    [getState]
  );

  const saveCustomDevCommand = useCallback(
    async (projectPath: string, command: string | null) => {
      await stopPromisesRef.current.get(projectPath);
      const s = getOrCreateState(projectPath);
      if (s.starting) return;
      const generation = ++s.startGeneration;
      const isCurrentSave = () =>
        statesRef.current.get(projectPath) === s && s.startGeneration === generation;
      s.starting = true;
      s.serverInstanceId = null;
      bumpServerLifecycle();
      try {
        await setCustomDevCommandApi(projectPath, command);
      } catch (e) {
        logger.error('Failed to save custom dev command', { error: e });
      }
      if (!isCurrentSave()) return;
      s.customCommand = command;
      bump();
      void trackEvent('custom_dev_command_saved', {
        has_command: !!command,
        $screen_name: 'Workspace',
      });

      const handleToStop = s.handle;
      s.handle = null;
      s.serverInstanceId = null;
      if (handleToStop) {
        try {
          await handleToStop.stop();
        } catch {
          /* Ignore */
        }
      }
      if (!isCurrentSave()) return;

      const cwd = await resolveDevServerCwd(projectPath);
      if (!isCurrentSave()) return;
      // Clearing the custom command on a generic project falls back to its
      // package.json `dev` script, exactly as a fresh open would (#1105).
      if (s.type === 'generic') {
        s.packageDevCommand = command ? null : await getPackageDevScriptCommand(cwd);
        if (!isCurrentSave()) return;
        bump();
      }
      const commandToRun = command ?? (s.type === 'generic' ? s.packageDevCommand : null);

      if (commandToRun) {
        try {
          s.unexpectedExit = null;
          s.outputBuffer = '';
          s.healthBuffer = '';
          s.outputVersion = 0;
          s.healthVersion = 0;
          bump();
          const startPromise = startDevServer(
            cwd,
            s.port,
            getWindowLabel(),
            createOutputHandler(projectPath),
            commandToRun
          );
          const startTask = startPromise.then(async (handle) => {
            if (!isCurrentSave()) {
              await handle.stop().catch(() => undefined);
              return null;
            }
            s.handle = handle;
            markServerStarted(s);
            wireExitWatcher(projectPath, s);
            return handle;
          });
          s.inFlightStart = startTask;
          const handle = await startTask;
          if (!handle || !isCurrentSave()) return;
          s.inFlightStart = null;
          bumpServerLifecycle();
        } catch (e) {
          logger.error('Failed to start custom dev server', { error: e });
        }
      }
      if (isCurrentSave()) {
        s.starting = false;
        s.inFlightStart = null;
        bumpServerLifecycle();
      }
    },
    [
      bump,
      bumpServerLifecycle,
      createOutputHandler,
      getOrCreateState,
      markServerStarted,
      wireExitWatcher,
    ]
  );

  return {
    // Refs (synthetic — read current project's slot)
    devServerRef,
    healthPanelRef,
    devServerOutputRef,
    healthOutputRef,

    // Current-project scalars
    devServerPort,
    knownDevServerPort,
    setDevServerPort,
    projectType,
    projectTypeResolved,
    setProjectType,
    isRestartingDevServer,
    customDevCommand,
    genericDevCommand,
    devCommands,
    setCustomDevCommand,
    devServerOutputVersion,
    healthOutputVersion,
    needsInstall,
    devServerUnexpectedExit,

    // Handlers
    handleHealthOutput,
    handleRestartDevServer,
    startServerForProject,
    withThumbnailServer,
    adoptServerForProject,
    serverLifecycleVersion,
    stopServer,
    stopAllServersExcept,
    stopAllServers,
    isServerRunning,
    isServerStarting,
    getProjectDevServerSnapshot,
    getProjectType,
    clearOutputBuffers,
    saveCustomDevCommand,
    clearNeedsInstall,
    writeToDevServer,
    resizeDevServer,
  };
}
