/**
 * Regression tests for `handleImportLocalFolder`'s expected-refusal routing.
 *
 * `register_external_project` refuses some folder picks by design (already
 * registered, home directory, not a project, …) — the backend marks those
 * `CommandError::Expected`, but the tag can't cross IPC, so the frontend
 * re-checks the guidance phrases (issue #518). Those refusals must surface as
 * *info* toasts and *warn* logs: an `'error'` toast re-reports through the
 * toast telemetry pipeline and a `logger.error` files a bug report — for
 * behavior that is working as intended (issue #535).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useProjectLifecycle, type UseProjectLifecycleParams } from './useProjectLifecycle';

vi.mock('../lib/project', () => ({
  getAutoAcceptMode: vi.fn().mockResolvedValue(false),
  setAutoAcceptMode: vi.fn().mockResolvedValue(undefined),
  detectWorkspaces: vi.fn().mockResolvedValue([]),
  getWorkspaceSubpath: vi.fn().mockResolvedValue(''),
  setWorkspaceSubpath: vi.fn().mockResolvedValue(undefined),
  getGenericDevCommand: vi.fn().mockResolvedValue({ custom: null, packageScript: null }),
  resolveWorkspacePath: vi.fn((root: string) => root),
}));
vi.mock('../lib/github', () => ({
  getProjectGitHubStatus: vi.fn().mockResolvedValue(null),
}));
vi.mock('./useIntegrationStatus', () => ({
  GITHUB_STATUS_FALLBACK: { connected: false },
}));
vi.mock('../lib/external-projects', () => ({
  registerExternalProject: vi.fn(),
  unregisterExternalProject: vi.fn().mockResolvedValue(undefined),
  isProjectExternal: vi.fn().mockResolvedValue(false),
}));
vi.mock('../lib/projectSessions', () => ({
  registerProjectSession: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/sessionRegistry', () => ({
  sessionRegistry: {
    getOrCreate: vi.fn(),
    resume: vi.fn(),
    getCustomTitles: vi.fn(() => new Map()),
    setTerminalTabs: vi.fn(),
  },
}));
vi.mock('../lib/accounts', () => ({
  assignActiveWorkspaceToNewProject: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/agent', () => ({
  getDefaultAgentId: vi.fn(() => 'claude-code'),
}));
vi.mock('../lib/window', () => ({
  setWindowTitle: vi.fn().mockResolvedValue(undefined),
  getWindowLabel: vi.fn(() => 'main'),
  findAndReservePort: vi.fn().mockResolvedValue(3000),
  getProjectWindow: vi.fn().mockResolvedValue(null),
  focusWindowByLabel: vi.fn().mockResolvedValue(undefined),
  clearStoredAutoOpenProject: vi.fn(),
  markAutoOpenDismissed: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('../lib/analytics', () => ({
  trackEvent: vi.fn(),
  trackError: vi.fn(),
  setActiveProject: vi.fn(),
}));
vi.mock('../lib/terminalDiagnostics', () => ({
  extractTerminalError: vi.fn(() => null),
}));
vi.mock('../lib/projectIdentity', () => ({
  getProjectId: vi.fn(() => 'proj-id'),
}));
vi.mock('../lib/session', () => ({
  startProjectSession: vi.fn(),
  endProjectSession: vi.fn(() => null),
}));

import { invoke } from '@tauri-apps/api/core';
import { registerExternalProject } from '../lib/external-projects';
import { getGenericDevCommand } from '../lib/project';
import { logger } from '../lib/logger';

type Fn = ReturnType<typeof vi.fn>;

function createParams(overrides?: Partial<UseProjectLifecycleParams>): UseProjectLifecycleParams {
  return {
    currentProject: null,
    setCurrentProject: vi.fn(),
    currentProjectPathRef: { current: null },
    setView: vi.fn(),
    setDevServerPort: vi.fn(),
    startServerForProject: vi.fn().mockResolvedValue('nextjs'),
    isServerRunning: vi.fn(() => false),
    adoptServerForProject: vi.fn(),
    restartDevServer: vi.fn().mockResolvedValue(undefined),
    clearNeedsInstall: vi.fn(),
    pasteToActiveTerminal: vi.fn(),
    terminalTabs: [],
    activeTerminalTab: 0,
    restoreTerminalTabs: vi.fn(),
    ensureProjectSeeded: vi.fn(),
    showToast: vi.fn(),
    setCleanupStatus: vi.fn(),
    clearScreenshotInterval: vi.fn(),
    startScreenshotInterval: vi.fn(),
    onPreviewReady: vi.fn(),
    setWorkspaceTab: vi.fn(),
    setIsPreviewHidden: vi.fn(),
    resetLayout: vi.fn(),
    setProjectGitHubStatus: vi.fn(),
    clearProjectStatuses: vi.fn(),
    fetchBranchInfo: vi.fn().mockResolvedValue(undefined),
    clearBranchState: vi.fn(),
    checkPluginSuggestion: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('handleImportLocalFolder — expected-refusal routing (#518/#535)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('routes a by-design refusal to an info toast and a warn log', async () => {
    vi.mocked(registerExternalProject).mockRejectedValue({
      type: 'Other',
      message: 'This project is already inside your projects folder. It will appear automatically.',
    });
    const params = createParams();
    const { result } = renderHook(() => useProjectLifecycle(params));

    await act(async () => {
      await result.current.handleImportLocalFolder();
    });

    expect(params.showToast).toHaveBeenCalledWith(
      'This project is already inside your projects folder. It will appear automatically.',
      'info'
    );
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.warn as Fn).toHaveBeenCalled();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.error as Fn).not.toHaveBeenCalled();
  });

  it('keeps the friendly already-registered message, as info', async () => {
    vi.mocked(registerExternalProject).mockRejectedValue({
      type: 'Other',
      message: 'This folder is already registered.',
    });
    const params = createParams();
    const { result } = renderHook(() => useProjectLifecycle(params));

    await act(async () => {
      await result.current.handleImportLocalFolder();
    });

    const [message, type] = vi.mocked(params.showToast).mock.calls[0];
    expect(type).toBe('info');
    expect(message).toContain('already in Ship Studio');
  });

  it('still surfaces genuine failures as error toasts and error logs', async () => {
    vi.mocked(registerExternalProject).mockRejectedValue({
      type: 'Io',
      message: 'disk exploded',
    });
    const params = createParams();
    const { result } = renderHook(() => useProjectLifecycle(params));

    await act(async () => {
      await result.current.handleImportLocalFolder();
    });

    expect(params.showToast).toHaveBeenCalledWith('I/O error: disk exploded', 'error');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.error as Fn).toHaveBeenCalled();
  });
});

describe('handleSelectProject — folder-gone toast routing (#640)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Make ensure_external_project_registered reject; everything else resolves. */
  function rejectRegistration(message: string) {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'ensure_external_project_registered'
        ? // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- deliberately a plain CommandError object, the shape under test
          Promise.reject({ type: 'Other', message })
        : Promise.resolve(undefined)
    );
  }

  it('shows the Expected "folder no longer exists" case as an info toast', async () => {
    rejectRegistration(
      "The folder '/x/legal-invoice' no longer exists — it may have been moved, renamed, or deleted outside Ship Studio"
    );
    const params = createParams();
    const { result } = renderHook(() => useProjectLifecycle(params));

    await act(async () => {
      await result.current.handleSelectProject({
        name: 'legal-invoice',
        path: '/x/legal-invoice',
        thumbnail: null,
      });
    });

    const [message, type] = vi.mocked(params.showToast).mock.calls[0];
    expect(message).toContain('its folder no longer exists');
    expect(type).toBe('info');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.error as Fn).not.toHaveBeenCalled();
  });

  it('shows the by-design auto-register refusal as an info toast (#752)', async () => {
    rejectRegistration(
      "Refusing to auto-register '/x/notes': it does not look like a project directory. Add it via the folder picker instead."
    );
    const params = createParams();
    const { result } = renderHook(() => useProjectLifecycle(params));

    await act(async () => {
      await result.current.handleSelectProject({
        name: 'notes',
        path: '/x/notes',
        thumbnail: null,
      });
    });

    const [message, type] = vi.mocked(params.showToast).mock.calls[0];
    expect(message).toContain("isn't a recognized project location");
    // 'error' toasts auto-file a bug report; this refusal is the guard working.
    expect(type).toBe('info');
  });

  it('keeps the unrecognized-location refusal as an error toast', async () => {
    rejectRegistration('Invalid path in validate_project_path: /x/elsewhere');
    const params = createParams();
    const { result } = renderHook(() => useProjectLifecycle(params));

    await act(async () => {
      await result.current.handleSelectProject({
        name: 'elsewhere',
        path: '/x/elsewhere',
        thumbnail: null,
      });
    });

    const [message, type] = vi.mocked(params.showToast).mock.calls[0];
    expect(message).toContain("isn't a recognized project location");
    expect(type).toBe('error');
  });
});

describe('handleSelectProject — leaving mid-open (stuck spinner)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoke).mockResolvedValue(undefined);
  });

  it('does not re-enter the workspace after the user went home during the dev-command lookup', async () => {
    let finishLookup!: (v: { custom: string | null; packageScript: string | null }) => void;
    const lookupStarted = new Promise<void>((started) => {
      vi.mocked(getGenericDevCommand).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishLookup = resolve;
            started();
          })
      );
    });
    const params = createParams({
      startServerForProject: vi.fn().mockResolvedValue('generic'),
    });
    const { result } = renderHook(() => useProjectLifecycle(params));

    let opening!: Promise<void>;
    act(() => {
      opening = result.current.handleSelectProject({
        name: 'tools',
        path: '/x/tools',
        thumbnail: null,
      });
    });
    await act(async () => {
      await lookupStarted;
    });

    act(() => {
      result.current.handleBackToProjects();
    });
    await act(async () => {
      finishLookup({ custom: null, packageScript: null });
      await opening;
    });

    const views = vi.mocked(params.setView).mock.calls.map(([v]) => v);
    expect(views[views.length - 1]).toBe('projects');
    expect(views.slice(views.lastIndexOf('projects'))).not.toContain('workspace');
  });
});

describe('handleSelectProject — dev server adoption', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoke).mockResolvedValue(undefined);
  });

  it('explicitly adopts a tracked server when opening its project', async () => {
    const params = createParams({
      isServerRunning: vi.fn(() => true),
      setDevServerPort: vi.fn(),
    });
    const { result } = renderHook(() => useProjectLifecycle(params));

    await act(async () => {
      await result.current.handleSelectProject(
        { name: 'tools', path: '/x/tools', thumbnail: null },
        { skipWorkspaceGate: true }
      );
    });

    expect(params.adoptServerForProject).toHaveBeenCalledWith('/x/tools');
    expect(params.startServerForProject).not.toHaveBeenCalled();
    expect(params.setDevServerPort).not.toHaveBeenCalled();
  });

  it('does not adopt a server when navigation is superseded during settings lookup', async () => {
    let finishSettings!: (value: boolean) => void;
    const { getAutoAcceptMode } = await import('../lib/project');
    vi.mocked(getAutoAcceptMode).mockImplementationOnce(
      () => new Promise((resolve) => (finishSettings = resolve))
    );
    const params = createParams({ isServerRunning: vi.fn(() => true) });
    const { result } = renderHook(() => useProjectLifecycle(params));

    let opening!: Promise<void>;
    act(() => {
      opening = result.current.handleSelectProject(
        { name: 'tools', path: '/x/tools', thumbnail: null },
        { skipWorkspaceGate: true }
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => result.current.handleBackToProjects());
    await act(async () => {
      finishSettings(true);
      await opening;
    });

    expect(params.adoptServerForProject).not.toHaveBeenCalled();
  });

  it('starts a server when the previously running server exits during settings lookup', async () => {
    let finishSettings!: (value: boolean) => void;
    let running = true;
    const { getAutoAcceptMode } = await import('../lib/project');
    vi.mocked(getAutoAcceptMode).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSettings = (value) => {
            running = false;
            resolve(value);
          };
        })
    );
    const params = createParams({ isServerRunning: vi.fn(() => running) });
    const { result } = renderHook(() => useProjectLifecycle(params));

    let opening!: Promise<void>;
    act(() => {
      opening = result.current.handleSelectProject(
        { name: 'tools', path: '/x/tools', thumbnail: null },
        { skipWorkspaceGate: true }
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      finishSettings(true);
      await opening;
    });

    expect(params.adoptServerForProject).not.toHaveBeenCalled();
    expect(params.startServerForProject).toHaveBeenCalledWith('/x/tools', 'tools', 3000, 'main');
  });

  it('does not kill or overwrite a server that starts during port lookup', async () => {
    let finishPortLookup!: (value: number) => void;
    let running = false;
    vi.mocked(invoke).mockImplementation((command) => {
      if (command === 'get_dev_server_port') {
        return new Promise((resolve) => {
          finishPortLookup = resolve;
        }) as never;
      }
      if (command === 'get_reserved_port_for_window') return Promise.resolve(null) as never;
      return Promise.resolve(undefined) as never;
    });
    const params = createParams({
      isServerRunning: vi.fn(() => running),
      adoptServerForProject: vi.fn(),
      setDevServerPort: vi.fn(),
    });
    const { result } = renderHook(() => useProjectLifecycle(params));
    let opening!: Promise<void>;

    act(() => {
      opening = result.current.handleSelectProject(
        { name: 'tools', path: '/x/tools', thumbnail: null },
        { skipWorkspaceGate: true }
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    running = true;
    await act(async () => {
      finishPortLookup(3333);
      await opening;
    });

    expect(params.adoptServerForProject).toHaveBeenCalledWith('/x/tools');
    expect(params.setDevServerPort).not.toHaveBeenCalled();
    expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'kill_port')).toBe(false);
    expect(params.startServerForProject).not.toHaveBeenCalled();
  });

  it('does not adopt a server after navigation is superseded during port reservation', async () => {
    let finishReservation!: (value: number) => void;
    let running = false;
    vi.mocked(invoke).mockImplementation((command) => {
      if (command === 'get_dev_server_port') {
        return Promise.resolve(null) as never;
      }
      return Promise.resolve(undefined) as never;
    });
    const { findAndReservePort } = await import('../lib/window');
    vi.mocked(findAndReservePort).mockImplementationOnce(
      () => new Promise((resolve) => (finishReservation = resolve))
    );
    const params = createParams({ isServerRunning: vi.fn(() => running) });
    const { result } = renderHook(() => useProjectLifecycle(params));
    let opening!: Promise<void>;

    act(() => {
      opening = result.current.handleSelectProject(
        { name: 'tools', path: '/x/tools', thumbnail: null },
        { skipWorkspaceGate: true }
      );
    });
    await act(async () => {
      while (!finishReservation) await Promise.resolve();
    });
    act(() => result.current.handleBackToProjects());
    running = true;
    await act(async () => {
      finishReservation(3000);
      await opening;
    });

    expect(params.adoptServerForProject).not.toHaveBeenCalled();
  });

  it('restarts an adopted server that exits while branch info loads', async () => {
    let running = true;
    let finishBranches!: () => void;
    const params = createParams({
      isServerRunning: vi.fn(() => running),
      fetchBranchInfo: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishBranches = resolve;
          })
      ),
    });
    const { result } = renderHook(() => useProjectLifecycle(params));
    let opening!: Promise<void>;

    act(() => {
      opening = result.current.handleSelectProject(
        { name: 'tools', path: '/x/tools', thumbnail: null },
        { skipWorkspaceGate: true }
      );
    });
    await act(async () => {
      while (!finishBranches) await Promise.resolve();
    });
    running = false;
    await act(async () => {
      finishBranches();
      await opening;
    });

    expect(params.startServerForProject).toHaveBeenCalledWith('/x/tools', 'tools', 3000, 'main');
  });
});
