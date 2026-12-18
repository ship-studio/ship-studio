import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useDevServer, filterProbeChunk, isProbeLine } from './useDevServer';
import { startDevServer } from '../lib/project';

function renderDevServerHook<T>(render: () => T) {
  const implementation = vi.mocked(startDevServer).getMockImplementation();
  if (implementation) {
    vi.mocked(startDevServer).mockImplementation((cwd, port, label, onOutput, command) => {
      onOutput?.(`  ➜  Local: http://localhost:${port}/\n`);
      return implementation(cwd, port, label, onOutput, command);
    });
  }
  return renderHook(render);
}

// Mock external dependencies
vi.mock('../lib/project', () => ({
  startDevServer: vi.fn().mockResolvedValue({
    pty: { kill: vi.fn() },
    stop: vi.fn().mockResolvedValue(undefined),
  }),
  getGenericDevCommand: vi.fn().mockResolvedValue({ custom: null, packageScript: null }),
  getPackageDevScriptCommand: vi.fn().mockResolvedValue(null),
  getDevServerPort: vi.fn().mockResolvedValue(null),
  setCustomDevCommand: vi.fn().mockResolvedValue(undefined),
  getForceStaticServe: vi.fn().mockResolvedValue(false),
  getWorkspaceSubpath: vi.fn().mockResolvedValue(null),
  detectWorkspaces: vi.fn().mockResolvedValue([]),
  resolveWorkspacePath: (path: string, subpath: string | null) =>
    subpath ? `${path}/${subpath}` : path,
  checkDependenciesInstalled: vi.fn().mockResolvedValue({
    installed: true,
    hasPackageJson: true,
    workspaceHasPackageJson: true,
  }),
}));

vi.mock('../lib/static-server', () => ({
  detectProjectType: vi.fn().mockResolvedValue('unknown'),
  startStaticServer: vi.fn().mockResolvedValue(8080),
  stopStaticServer: vi.fn().mockResolvedValue(undefined),
  isMobileProjectType: (type: string) => type === 'reactnative' || type === 'flutter',
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../lib/analytics', () => ({
  trackEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../lib/window', () => ({
  getWindowLabel: vi.fn().mockReturnValue('main'),
  findAndReservePort: vi.fn().mockResolvedValue(3100),
  findAndReservePortWithOwnership: vi.fn().mockResolvedValue({ port: 3100, newly_reserved: true }),
  releaseReservedPort: vi.fn().mockResolvedValue(undefined),
  releaseReservedPortIfMatches: vi.fn().mockResolvedValue(true),
}));

// Stable across renders, like the real no-op fallback: `showToast` is a
// dependency of the hook's callbacks.
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../contexts/ToastContext', () => ({
  useOptionalToast: () => toast,
}));

vi.mock('../lib/logger', () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

describe('useDevServer', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    // Clear call history, then re-apply defaults for mocks used by most tests.
    const project = await import('../lib/project');
    vi.mocked(project.startDevServer).mockImplementation((_cwd, port, _label, onOutput) => {
      onOutput?.(`  ➜    ➜  Local: http://localhost:${port}/\n`);
      return Promise.resolve({
        pty: { kill: vi.fn() } as never,
        stop: vi.fn().mockResolvedValue(undefined),
      } as never);
    });
    vi.mocked(project.getGenericDevCommand).mockResolvedValue({
      custom: null,
      packageScript: null,
    });
    vi.mocked(project.getPackageDevScriptCommand).mockResolvedValue(null);
    vi.mocked(project.getDevServerPort).mockResolvedValue(null);
    vi.mocked(project.getForceStaticServe).mockResolvedValue(false);
    vi.mocked(project.getWorkspaceSubpath).mockResolvedValue(null);
    vi.mocked(project.detectWorkspaces).mockResolvedValue([]);
    vi.mocked(project.checkDependenciesInstalled).mockResolvedValue({
      installed: true,
      hasPackageJson: true,
      workspaceHasPackageJson: true,
    });
    const window = await import('../lib/window');
    vi.mocked(window.findAndReservePort).mockResolvedValue(3100);
    vi.mocked(window.findAndReservePortWithOwnership).mockResolvedValue({
      port: 3100,
      newly_reserved: true,
    });
    const { invoke } = await import('@tauri-apps/api/core');
    vi.mocked(invoke).mockImplementation(
      (command) =>
        Promise.resolve(command === 'get_reserved_port_for_window' ? null : undefined) as never
    );
  });

  it('initializes with default state', () => {
    const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

    expect(result.current.devServerPort).toBe(3000);
    // No reservation, bind, or announcement yet — 3000 is a placeholder, not
    // a port that belongs to this project.
    expect(result.current.knownDevServerPort).toBeNull();
    expect(result.current.projectType).toBe('unknown');
    expect(result.current.projectTypeResolved).toBe(false);
    expect(result.current.isRestartingDevServer).toBe(false);
    expect(result.current.devServerOutputVersion).toBe(0);
    expect(result.current.healthOutputVersion).toBe(0);
  });

  describe('health output buffering', () => {
    it('accumulates health output', () => {
      vi.useFakeTimers();
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      act(() => {
        result.current.handleHealthOutput('line 1\n');
      });
      expect(result.current.healthOutputRef.current).toBe('line 1\n');
      expect(result.current.healthOutputVersion).toBe(1);

      act(() => {
        result.current.handleHealthOutput('line 2\n');
      });
      expect(result.current.healthOutputRef.current).toBe('line 1\nline 2\n');
      // Second call is throttled — version bumps after the throttle delay
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(result.current.healthOutputVersion).toBe(2);
      vi.useRealTimers();
    });

    it('truncates health output at 100KB', () => {
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      const largeChunk = 'x'.repeat(60000);

      act(() => {
        result.current.handleHealthOutput(largeChunk);
      });
      act(() => {
        result.current.handleHealthOutput(largeChunk);
      });

      expect(result.current.healthOutputRef.current.length).toBe(100000);
    });
  });

  describe('clearOutputBuffers', () => {
    it('clears both output buffers and resets versions', () => {
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      act(() => {
        result.current.handleHealthOutput('data');
      });
      expect(result.current.healthOutputVersion).toBeGreaterThan(0);

      act(() => {
        result.current.clearOutputBuffers();
      });

      expect(result.current.devServerOutputRef.current).toBe('');
      expect(result.current.healthOutputRef.current).toBe('');
      expect(result.current.devServerOutputVersion).toBe(0);
      expect(result.current.healthOutputVersion).toBe(0);
    });
  });

  describe('setDevServerPort', () => {
    it('updates the dev server port', () => {
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      act(() => {
        result.current.setDevServerPort(8080);
      });

      expect(result.current.devServerPort).toBe(8080);
      expect(result.current.knownDevServerPort).toBe(8080);
    });
  });

  describe('announced-port adoption', () => {
    /** Start a PTY dev server and capture its output callback so tests can
     *  feed it framework banner lines. */
    async function startWithCapturedOutput(result: {
      current: ReturnType<typeof useDevServer>;
    }): Promise<(data: string) => void> {
      const project = await import('../lib/project');
      const staticServer = await import('../lib/static-server');
      vi.mocked(staticServer.detectProjectType).mockResolvedValue('nextjs');
      let onOutput: ((data: string) => void) | undefined;
      vi.mocked(project.startDevServer).mockImplementation((_cwd, _port, _label, out) => {
        onOutput = out;
        return Promise.resolve({
          pty: { kill: vi.fn(), onExit: vi.fn() } as never,
          stop: vi.fn().mockResolvedValue(undefined),
        } as never);
      });
      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'proj', 3100, 'main');
      });
      expect(onOutput).toBeDefined();
      return onOutput!;
    }

    it('adopts the port the dev server announces in its own output', async () => {
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      const onOutput = await startWithCapturedOutput(result);

      expect(result.current.devServerPort).toBe(3100);
      expect(result.current.knownDevServerPort).toBe(3100);

      // The requested port was taken — the framework auto-incremented.
      act(() => {
        onOutput('  ➜  Local:   http://localhost:3101/\n');
      });

      expect(result.current.devServerPort).toBe(3101);
      expect(result.current.knownDevServerPort).toBe(3101);
    });

    it('strips ANSI colors before reading the announcement', async () => {
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      const onOutput = await startWithCapturedOutput(result);

      act(() => {
        onOutput(
          '  \x1b[32m➜\x1b[0m  \x1b[1mLocal\x1b[0m:   \x1b[36mhttp://localhost:4444/\x1b[0m\n'
        );
      });

      expect(result.current.devServerPort).toBe(4444);
    });

    it('does not move the port for incidental localhost mentions', async () => {
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      const onOutput = await startWithCapturedOutput(result);

      act(() => {
        onOutput('proxying api requests to http://localhost:8080\n');
      });

      expect(result.current.devServerPort).toBe(3100);
    });

    it('handles announcements split across PTY chunks', async () => {
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      const onOutput = await startWithCapturedOutput(result);

      act(() => {
        onOutput('  - Local:        http://loc');
      });
      expect(result.current.devServerPort).toBe(3100);
      act(() => {
        onOutput('alhost:3102\n');
      });
      expect(result.current.devServerPort).toBe(3102);
    });
  });

  describe('setProjectType', () => {
    it('updates the project type', () => {
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      act(() => {
        result.current.setProjectType('statichtml');
      });

      expect(result.current.projectType).toBe('statichtml');
      expect(result.current.projectTypeResolved).toBe(true);
    });
  });

  describe('startServerForProject', () => {
    it('detects project type and starts static server for statichtml', async () => {
      const { detectProjectType, startStaticServer } = await import('../lib/static-server');
      vi.mocked(detectProjectType).mockResolvedValue('statichtml');
      vi.mocked(startStaticServer).mockResolvedValue(9090);

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      let detectedType: string | undefined;
      await act(async () => {
        detectedType = await result.current.startServerForProject(
          '/path/to/project',
          'my-project',
          3000,
          'main'
        );
      });

      expect(detectedType).toBe('statichtml');
      expect(result.current.projectType).toBe('statichtml');
      expect(result.current.devServerPort).toBe(9090);
      expect(startStaticServer).toHaveBeenCalledWith(
        'main',
        '/path/to/project',
        '/path/to/project'
      );
    });

    it('serves a generic project statically when force_static_serve is set', async () => {
      // A static site with a package.json detects as `generic`, which would
      // otherwise start no server. force_static_serve overrides it to static.
      const { detectProjectType, startStaticServer } = await import('../lib/static-server');
      const { getForceStaticServe, startDevServer } = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('generic');
      vi.mocked(getForceStaticServe).mockResolvedValue(true);
      vi.mocked(startStaticServer).mockResolvedValue(9091);

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      let detectedType: string | undefined;
      await act(async () => {
        detectedType = await result.current.startServerForProject(
          '/path/to/project',
          'my-project',
          3000,
          'main'
        );
      });

      expect(detectedType).toBe('statichtml');
      expect(result.current.projectType).toBe('statichtml');
      expect(startStaticServer).toHaveBeenCalledWith(
        'main',
        '/path/to/project',
        '/path/to/project'
      );
      // It must NOT fall into the generic/no-command branch that starts nothing.
      expect(startDevServer).not.toHaveBeenCalled();
    });

    it('leaves a generic project as-is when force_static_serve is off', async () => {
      const { detectProjectType, startStaticServer } = await import('../lib/static-server');
      const { getForceStaticServe } = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('generic');
      vi.mocked(getForceStaticServe).mockResolvedValue(false);

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      expect(result.current.projectType).toBe('generic');
      expect(startStaticServer).not.toHaveBeenCalled();
    });

    it("runs a generic project's package.json dev script when no custom command is set (#1105)", async () => {
      // A pnpm/Turborepo root: package.json with `"dev": "turbo run dev"` but
      // no framework config, so it detects as `generic`.
      const { detectProjectType } = await import('../lib/static-server');
      const { getGenericDevCommand, startDevServer } = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('generic');
      vi.mocked(getGenericDevCommand).mockResolvedValue({
        custom: null,
        packageScript: 'pnpm run dev',
      });

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      expect(getGenericDevCommand).toHaveBeenCalledWith('/path/to/project', '/path/to/project');
      expect(startDevServer).toHaveBeenCalledWith(
        '/path/to/project',
        3000,
        'main',
        expect.any(Function),
        'pnpm run dev'
      );
      expect(result.current.customDevCommand).toBeNull();
      expect(result.current.genericDevCommand).toBe('pnpm run dev');
    });

    it('prefers a configured custom command over the dev script for generic projects', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { getGenericDevCommand, startDevServer } = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('generic');
      vi.mocked(getGenericDevCommand).mockResolvedValue({
        custom: 'nx serve web',
        packageScript: null,
      });

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      expect(startDevServer).toHaveBeenCalledWith(
        '/path/to/project',
        3000,
        'main',
        expect.any(Function),
        'nx serve web'
      );
      expect(result.current.customDevCommand).toBe('nx serve web');
      expect(result.current.genericDevCommand).toBe('nx serve web');
    });

    it('starts nothing for a generic project with neither a custom command nor a dev script', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('generic');

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      expect(startDevServer).not.toHaveBeenCalled();
      expect(result.current.genericDevCommand).toBeNull();
    });

    it('reads the dev script from the picked workspace, not the repo root', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { getGenericDevCommand, getWorkspaceSubpath } = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('generic');
      vi.mocked(getWorkspaceSubpath).mockResolvedValue('packages/server');

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      expect(getGenericDevCommand).toHaveBeenCalledWith(
        '/path/to/project',
        '/path/to/project/packages/server'
      );
    });

    it('warns instead of reporting when the project folder is gone (issue #1075)', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { getWorkspaceSubpath } = await import('../lib/project');
      const { logger } = await import('../lib/logger');
      vi.mocked(detectProjectType).mockResolvedValue('generic');
      vi.mocked(getWorkspaceSubpath).mockRejectedValue({
        type: 'Other',
        message:
          "The folder '<redacted>' no longer exists — it may have been moved, renamed, or deleted outside Ship Studio",
        expected: true,
      });

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
      expect(logger.warn).toHaveBeenCalledWith(
        '[DevServer] getWorkspaceSubpath failed; using repo root as cwd',
        expect.objectContaining({ projectPath: '/path/to/project' })
      );
      // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
      expect(logger.error).not.toHaveBeenCalledWith(
        '[DevServer] getWorkspaceSubpath failed; using repo root as cwd',
        expect.anything()
      );
    });

    it('falls back to the dev script when a generic custom command is cleared', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { getGenericDevCommand, getPackageDevScriptCommand, startDevServer } =
        await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('generic');
      vi.mocked(getGenericDevCommand).mockResolvedValue({
        custom: 'make serve',
        packageScript: null,
      });
      vi.mocked(getPackageDevScriptCommand).mockResolvedValue('pnpm run dev');

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });
      vi.mocked(startDevServer).mockClear();

      await act(async () => {
        await result.current.saveCustomDevCommand('/path/to/project', null);
      });

      expect(startDevServer).toHaveBeenCalledTimes(1);
      const call = vi.mocked(startDevServer).mock.calls[0];
      expect(call[0]).toBe('/path/to/project');
      expect(call[4]).toBe('pnpm run dev');
      expect(result.current.customDevCommand).toBeNull();
      expect(result.current.genericDevCommand).toBe('pnpm run dev');
    });

    it('starts dev server for non-static projects', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      expect(result.current.projectType).toBe('nextjs');
      expect(startDevServer).toHaveBeenCalledWith(
        '/path/to/project',
        3000,
        'main',
        expect.any(Function)
      );
    });

    it('ends the starting lifecycle when dependencies are missing', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer, checkDependenciesInstalled } = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(checkDependenciesInstalled).mockResolvedValue({
        installed: false,
        hasPackageJson: true,
        workspaceHasPackageJson: true,
      });

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      const versionBefore = result.current.serverLifecycleVersion;

      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      expect(startDevServer).not.toHaveBeenCalled();
      expect(result.current.getProjectDevServerSnapshot('/path/to/project').status).toBe(
        'not-running'
      );
      expect(result.current.isServerStarting('/path/to/project')).toBe(false);
      // One bump entering 'starting', one leaving it — memoized consumers
      // (the sidebar row) only re-read the snapshot when this changes.
      expect(result.current.serverLifecycleVersion).toBe(versionBefore + 2);
    });

    it('skips the dev server when a framework config exists but no package.json (issue #593)', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer, checkDependenciesInstalled } = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(checkDependenciesInstalled).mockResolvedValue({
        installed: true,
        hasPackageJson: false,
        workspaceHasPackageJson: false,
      });

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      expect(result.current.projectType).toBe('nextjs');
      expect(startDevServer).not.toHaveBeenCalled();
    });

    it('skips the dev server when the workspace subpath has no package.json even though the repo root does (issue #656)', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer, checkDependenciesInstalled, getWorkspaceSubpath } =
        await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(getWorkspaceSubpath).mockResolvedValue('apps/web');
      // Root has a package.json (so the OR-based flag is true), but the picked
      // workspace subpath does not — the spawn at the subpath would be doomed.
      vi.mocked(checkDependenciesInstalled).mockResolvedValue({
        installed: true,
        hasPackageJson: true,
        workspaceHasPackageJson: false,
      });

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      expect(result.current.projectType).toBe('nextjs');
      expect(startDevServer).not.toHaveBeenCalled();
    });

    it('starts the dev server at the workspace subpath when it has its own package.json', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer, checkDependenciesInstalled, getWorkspaceSubpath } =
        await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(getWorkspaceSubpath).mockResolvedValue('apps/web');
      vi.mocked(checkDependenciesInstalled).mockResolvedValue({
        installed: true,
        hasPackageJson: true,
        workspaceHasPackageJson: true,
      });

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      expect(startDevServer).toHaveBeenCalledWith(
        '/path/to/project/apps/web',
        3000,
        'main',
        expect.any(Function)
      );
    });

    it('still starts the dev server when the backend predates workspaceHasPackageJson', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer, checkDependenciesInstalled, getWorkspaceSubpath } =
        await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(getWorkspaceSubpath).mockResolvedValue('apps/web');
      // Older backend: field absent from the payload.
      vi.mocked(checkDependenciesInstalled).mockResolvedValue({
        installed: true,
        hasPackageJson: true,
      } as never);

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'my-project', 3000, 'main');
      });

      expect(startDevServer).toHaveBeenCalled();
    });

    it('does not start a web dev server for native mobile projects', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('reactnative');

      const { result } = renderDevServerHook(() => useDevServer('/path/to/mobile'));

      await act(async () => {
        await result.current.startServerForProject('/path/to/mobile', 'mobile', 3000, 'main');
      });

      expect(result.current.projectType).toBe('reactnative');
      expect(startDevServer).not.toHaveBeenCalled();
    });

    it('defaults to unknown on detection failure', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      vi.mocked(detectProjectType).mockRejectedValue(new Error('fail'));

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      let detectedType: string | undefined;
      await act(async () => {
        detectedType = await result.current.startServerForProject(
          '/path/to/project',
          'my-project',
          3000,
          'main'
        );
      });

      expect(detectedType).toBe('unknown');
      expect(result.current.projectTypeResolved).toBe(true);
    });
  });

  describe('withThumbnailServer', () => {
    it('requires a selected workspace before starting a monorepo thumbnail server', async () => {
      const { detectWorkspaces, getWorkspaceSubpath } = await import('../lib/project');
      const { findAndReservePortWithOwnership } = await import('../lib/window');
      const { startDevServer } = await import('../lib/project');
      vi.mocked(getWorkspaceSubpath).mockResolvedValue(null);
      vi.mocked(detectWorkspaces).mockResolvedValue([
        {
          name: 'web',
          relativePath: 'apps/web',
          devScript: 'vite',
          portHint: null,
          isWeb: true,
        },
      ]);
      const { result } = renderDevServerHook(() => useDevServer(null));

      await act(async () => {
        await expect(result.current.withThumbnailServer('/repo', 'repo', vi.fn())).rejects.toThrow(
          'Open the project and pick a workspace'
        );
      });

      expect(findAndReservePortWithOwnership).not.toHaveBeenCalled();
      expect(startDevServer).not.toHaveBeenCalled();
    });

    it('resolves the selected workspace once and starts from its directory', async () => {
      const { detectWorkspaces, getGenericDevCommand, getWorkspaceSubpath, startDevServer } =
        await import('../lib/project');
      const { detectProjectType } = await import('../lib/static-server');
      const { invoke } = await import('@tauri-apps/api/core');
      vi.mocked(getWorkspaceSubpath).mockResolvedValue('apps/web');
      vi.mocked(detectProjectType).mockResolvedValue('generic');
      vi.mocked(getGenericDevCommand).mockResolvedValue({
        custom: 'node server.js',
        packageScript: null,
      });
      vi.mocked(invoke).mockImplementation(
        (command) =>
          Promise.resolve(
            command === 'get_reserved_port_for_window'
              ? null
              : command === 'project_pty_owns_listener'
          ) as never
      );
      vi.mocked(startDevServer).mockImplementation((_cwd, _port, _label, _onOutput) => {
        return Promise.resolve({
          pty: { kill: vi.fn() } as never,
          stop: vi.fn().mockResolvedValue(undefined),
        } as never);
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));
      const { result } = renderHook(() => useDevServer(null));
      const capture = vi.fn().mockResolvedValue(undefined);

      await act(async () => {
        await result.current.withThumbnailServer('/repo', 'repo', capture);
      });

      expect(getWorkspaceSubpath).toHaveBeenCalledOnce();
      expect(detectWorkspaces).not.toHaveBeenCalled();
      expect(startDevServer).toHaveBeenCalledWith(
        '/repo/apps/web',
        3100,
        'main',
        expect.any(Function),
        'node server.js'
      );
      expect(invoke).toHaveBeenCalledWith(
        'project_pty_owns_listener',
        expect.objectContaining({
          windowLabel: 'main',
          projectPath: '/repo/apps/web',
        })
      );
      expect(capture).toHaveBeenCalledOnce();
    });

    it('uses the registered workspace cwd when reusing a managed quiet server', async () => {
      const { getGenericDevCommand, getWorkspaceSubpath, startDevServer } =
        await import('../lib/project');
      const { detectProjectType } = await import('../lib/static-server');
      const { invoke } = await import('@tauri-apps/api/core');
      vi.mocked(getWorkspaceSubpath).mockResolvedValue('apps/web');
      vi.mocked(detectProjectType).mockResolvedValue('generic');
      vi.mocked(getGenericDevCommand).mockResolvedValue({
        custom: 'node server.js',
        packageScript: null,
      });
      vi.mocked(invoke).mockImplementation(
        (command) => Promise.resolve(command === 'project_pty_owns_listener') as never
      );
      vi.mocked(startDevServer).mockResolvedValue({
        pty: { kill: vi.fn() } as never,
        stop: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      const { result } = renderHook(() => useDevServer(null));
      const capture = vi.fn().mockResolvedValue(undefined);
      await act(async () => {
        await result.current.startServerForProject('/repo', 'repo', 3100, 'main');
        await result.current.withThumbnailServer('/repo', 'repo', capture);
      });

      expect(invoke).toHaveBeenCalledWith('project_pty_owns_listener', {
        windowLabel: 'main',
        projectPath: '/repo/apps/web',
        port: 3100,
      });
      expect(capture).toHaveBeenCalledWith(3100);
    });

    it('does not reserve a dev port for a static thumbnail server', async () => {
      const { detectProjectType, startStaticServer } = await import('../lib/static-server');
      const { findAndReservePortWithOwnership } = await import('../lib/window');
      vi.mocked(detectProjectType).mockResolvedValue('statichtml');
      vi.mocked(startStaticServer).mockResolvedValue(9090);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));
      const { result } = renderDevServerHook(() => useDevServer(null));

      await act(async () => {
        await result.current.withThumbnailServer(
          '/site',
          'site',
          vi.fn().mockResolvedValue(undefined)
        );
      });

      expect(findAndReservePortWithOwnership).not.toHaveBeenCalled();
    });

    it('starts a static site, waits for its bound port, captures, then stops its own server', async () => {
      const { detectProjectType, startStaticServer, stopStaticServer } =
        await import('../lib/static-server');
      vi.mocked(detectProjectType).mockResolvedValue('statichtml');
      vi.mocked(startStaticServer).mockResolvedValue(9090);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      const { result } = renderDevServerHook(() => useDevServer(null));
      const capture = vi.fn().mockResolvedValue(undefined);

      await act(async () => {
        await result.current.withThumbnailServer('/path/to/site', 'site', capture);
      });

      expect(startStaticServer).toHaveBeenCalledWith('main', '/path/to/site', '/path/to/site');
      expect(capture).toHaveBeenCalledWith(9090);
      expect(stopStaticServer).toHaveBeenCalledWith('main', '/path/to/site');
    });

    it('keeps an unadopted thumbnail server during retention cleanup until capture finishes', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      const stop = vi.fn().mockResolvedValue(undefined);
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(startDevServer).mockImplementation((_cwd, port, _label, onOutput) => {
        onOutput?.(`  ➜  Local: http://localhost:${port}/\n`);
        return Promise.resolve({ pty: { kill: vi.fn() } as never, stop } as never);
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      let finishCapture!: () => void;
      let captureStarted!: () => void;
      const captureReady = new Promise<void>((resolve) => {
        captureStarted = resolve;
      });
      const capturePending = new Promise<void>((resolve) => {
        finishCapture = resolve;
      });
      const { result } = renderDevServerHook(() => useDevServer(null));
      let thumbnail!: Promise<void>;

      act(() => {
        thumbnail = result.current.withThumbnailServer('/thumbnail-project', 'project', () => {
          captureStarted();
          return capturePending;
        });
      });
      await captureReady;

      await act(async () => {
        await result.current.stopAllServersExcept(null);
      });
      expect(stop).not.toHaveBeenCalled();
      expect(result.current.isServerRunning('/thumbnail-project')).toBe(true);

      await act(async () => {
        finishCapture();
        await thumbnail;
      });
      expect(stop).toHaveBeenCalledOnce();
      expect(result.current.isServerRunning('/thumbnail-project')).toBe(false);
    });

    it('cleans up static thumbnail ownership when explicitly stopped during capture', async () => {
      const { detectProjectType, startStaticServer, stopStaticServer } =
        await import('../lib/static-server');
      vi.mocked(detectProjectType).mockResolvedValue('statichtml');
      vi.mocked(startStaticServer).mockResolvedValue(9090);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      let finishCapture!: () => void;
      let captureStarted!: () => void;
      const captureReady = new Promise<void>((resolve) => {
        captureStarted = resolve;
      });
      const capturePending = new Promise<void>((resolve) => {
        finishCapture = resolve;
      });
      const { result } = renderDevServerHook(() => useDevServer(null));
      let thumbnail!: Promise<void>;

      act(() => {
        thumbnail = result.current.withThumbnailServer('/static-thumbnail', 'site', () => {
          captureStarted();
          return capturePending;
        });
      });
      await captureReady;

      await act(async () => {
        await result.current.stopServer('/static-thumbnail');
      });
      expect(stopStaticServer).toHaveBeenCalledTimes(1);
      expect(result.current.isServerRunning('/static-thumbnail')).toBe(false);

      await act(async () => {
        finishCapture();
        await thumbnail;
      });

      // The capture's finally block must not stop a server that explicit Stop
      // already tore down.
      await act(async () => {
        await result.current.stopServer('/static-thumbnail');
      });
      expect(stopStaticServer).toHaveBeenCalledTimes(1);
    });

    it('reuses an app-managed server without stopping it', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      const { findAndReservePortWithOwnership } = await import('../lib/window');
      const stop = vi.fn().mockResolvedValue(undefined);
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(startDevServer).mockImplementation((_cwd, port, _label, onOutput) => {
        onOutput?.(`  ➜  Local: http://localhost:${port}/\n`);
        return Promise.resolve({ pty: { kill: vi.fn() } as never, stop } as never);
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'project', 3200, 'main');
      });
      const capture = vi.fn().mockResolvedValue(undefined);

      await act(async () => {
        await result.current.withThumbnailServer('/path/to/project', 'project', capture);
      });

      expect(capture).toHaveBeenCalledWith(3200);
      expect(startDevServer).toHaveBeenCalledTimes(1);
      expect(findAndReservePortWithOwnership).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
    });

    it('waits for an app-managed start already in progress', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      const { findAndReservePortWithOwnership } = await import('../lib/window');
      let resolveDetection!: (type: 'nextjs') => void;
      const detection = new Promise<'nextjs'>((resolve) => {
        resolveDetection = resolve;
      });
      vi.mocked(detectProjectType).mockReturnValue(detection);
      vi.mocked(startDevServer).mockResolvedValue({
        pty: { kill: vi.fn() } as never,
        stop: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      const { result } = renderDevServerHook(() => useDevServer(null));
      const capture = vi.fn().mockResolvedValue(undefined);

      await act(async () => {
        const existingStart = result.current.startServerForProject(
          '/path/to/project',
          'project',
          3200,
          'main'
        );
        const thumbnail = result.current.withThumbnailServer(
          '/path/to/project',
          'project',
          capture
        );
        resolveDetection('nextjs');
        await Promise.all([existingStart, thumbnail]);
      });

      expect(findAndReservePortWithOwnership).not.toHaveBeenCalled();
      expect(startDevServer).toHaveBeenCalledTimes(1);
      expect(capture).toHaveBeenCalledWith(3200);
    });

    it('keeps status reads pure and stops a temporary server for the active project', async () => {
      const { invoke } = await import('@tauri-apps/api/core');
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      const { findAndReservePortWithOwnership, releaseReservedPort } =
        await import('../lib/window');
      vi.mocked(invoke).mockResolvedValue(null as never);
      const stop = vi.fn().mockResolvedValue(undefined);
      let finishDetection!: (type: 'nextjs') => void;
      let signalDetection!: () => void;
      const detectionStarted = new Promise<void>((resolve) => {
        signalDetection = resolve;
      });
      vi.mocked(detectProjectType)
        .mockResolvedValueOnce('nextjs')
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishDetection = (type) => resolve(type);
              signalDetection();
            })
        );
      vi.mocked(startDevServer).mockResolvedValue({
        pty: { kill: vi.fn() } as never,
        stop,
      } as never);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));
      let operation!: Promise<void>;

      act(() => {
        operation = result.current.withThumbnailServer('/path/to/project', 'project', () => {
          expect(result.current.isServerRunning('/path/to/project')).toBe(true);
          expect(result.current.isServerStarting('/path/to/project')).toBe(false);
          return Promise.resolve();
        });
      });

      await detectionStarted;
      expect(result.current.isServerStarting('/path/to/project')).toBe(true);
      await act(async () => {
        finishDetection('nextjs');
        await operation;
      });

      expect(stop).toHaveBeenCalledOnce();
      expect(invoke).toHaveBeenCalledWith('get_reserved_port_for_window', {
        windowLabel: 'main',
        projectPath: '/path/to/project',
      });
      expect(findAndReservePortWithOwnership).toHaveBeenCalledOnce();
      expect(releaseReservedPort).toHaveBeenCalledOnce();
    });

    it('keeps a temporary server when project opening explicitly adopts it', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      const stop = vi.fn().mockResolvedValue(undefined);
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(startDevServer).mockResolvedValue({
        pty: { kill: vi.fn() } as never,
        stop,
      } as never);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      const { result } = renderDevServerHook(() => useDevServer(null));

      await act(async () => {
        await result.current.withThumbnailServer('/path/to/project', 'project', () => {
          result.current.adoptServerForProject('/path/to/project');
          return Promise.resolve();
        });
      });

      expect(stop).not.toHaveBeenCalled();
    });

    it('releases its reservation when the temporary process exits during capture', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      const { releaseReservedPort } = await import('../lib/window');
      let onExit!: (event: { exitCode: number }) => void;
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(startDevServer).mockResolvedValue({
        pty: {
          kill: vi.fn(),
          onExit: (callback: typeof onExit) => {
            onExit = callback;
            return { dispose: vi.fn() };
          },
        } as never,
        stop: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));
      const { result } = renderDevServerHook(() => useDevServer(null));

      await act(async () => {
        await result.current.withThumbnailServer('/temporary', 'temporary', () => {
          onExit({ exitCode: 1 });
          return Promise.resolve();
        });
      });

      expect(releaseReservedPort).toHaveBeenCalledOnce();
    });

    it('releases the reservation when a timed-out stop eventually completes', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      const { releaseReservedPort } = await import('../lib/window');
      let finishStop!: () => void;
      const stop = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishStop = resolve;
          })
      );
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(startDevServer).mockResolvedValue({
        pty: { kill: vi.fn() } as never,
        stop,
      } as never);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));
      vi.useFakeTimers();
      const { result } = renderDevServerHook(() => useDevServer(null));

      await act(async () => {
        const operation = result.current.withThumbnailServer(
          '/slow-stop',
          'slow-stop',
          vi.fn().mockResolvedValue(undefined)
        );
        await vi.runAllTimersAsync();
        await operation;
      });
      expect(stop).toHaveBeenCalledOnce();
      expect(releaseReservedPort).not.toHaveBeenCalled();

      await act(async () => {
        finishStop();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(releaseReservedPort).toHaveBeenCalledOnce();
    });

    it('does not stop a replacement server created while capture is running', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      const originalStop = vi.fn().mockResolvedValue(undefined);
      const replacementStop = vi.fn().mockResolvedValue(undefined);
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(startDevServer)
        .mockImplementationOnce((_cwd, port, _label, onOutput) => {
          onOutput?.(`  ➜  Local: http://localhost:${port}/\n`);
          return Promise.resolve({ pty: { kill: vi.fn() } as never, stop: originalStop } as never);
        })
        .mockImplementationOnce((_cwd, port, _label, onOutput) => {
          onOutput?.(`  ➜  Local: http://localhost:${port}/\n`);
          return Promise.resolve({
            pty: { kill: vi.fn() } as never,
            stop: replacementStop,
          } as never);
        });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      const { result } = renderDevServerHook(() => useDevServer(null));

      await act(async () => {
        await result.current.withThumbnailServer('/path/to/project', 'project', async () => {
          await result.current.stopServer('/path/to/project');
          await result.current.startServerForProject('/path/to/project', 'project', 3200, 'main');
        });
      });

      expect(originalStop).toHaveBeenCalledOnce();
      expect(replacementStop).not.toHaveBeenCalled();
    });

    it('tracks the server-announced port and stops its temporary server when capture fails', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { getGenericDevCommand, startDevServer } = await import('../lib/project');
      const stop = vi.fn().mockResolvedValue(undefined);
      vi.mocked(detectProjectType).mockResolvedValue('generic');
      vi.mocked(getGenericDevCommand).mockResolvedValue({
        custom: 'pnpm run preview',
        packageScript: null,
      });
      vi.mocked(startDevServer).mockImplementation((_cwd, _port, _label, onOutput) => {
        onOutput?.('  ➜  Local: http://localhost:3211/\n');
        return Promise.resolve({
          pty: { kill: vi.fn() } as never,
          stop,
        } as never);
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      const { result } = renderDevServerHook(() => useDevServer(null));
      const capture = vi.fn((_port: number) => Promise.reject(new Error('capture failed')));

      await act(async () => {
        await expect(
          result.current.withThumbnailServer('/path/to/generic', 'generic', capture)
        ).rejects.toThrow('capture failed');
      });

      expect(startDevServer).toHaveBeenCalledWith(
        '/path/to/generic',
        3100,
        'main',
        expect.any(Function),
        'pnpm run preview'
      );
      expect(capture).toHaveBeenCalledWith(3211);
      expect(stop).toHaveBeenCalledOnce();
    });

    it('does not capture a response from a port the managed server never announced', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(startDevServer).mockResolvedValue({
        pty: { kill: vi.fn() } as never,
        stop: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));
      vi.useFakeTimers();

      const { result } = renderHook(() => useDevServer(null));
      const capture = vi.fn().mockResolvedValue(undefined);
      let operation!: Promise<void>;
      act(() => {
        operation = result.current.withThumbnailServer('/unannounced', 'project', capture);
      });
      const rejection = expect(operation).rejects.toThrow('did not become ready');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      await rejection;

      expect(capture).not.toHaveBeenCalled();
    });

    it('uses PTY listener ownership for a quiet custom server', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { getGenericDevCommand, startDevServer } = await import('../lib/project');
      const { invoke } = await import('@tauri-apps/api/core');
      vi.mocked(detectProjectType).mockResolvedValue('generic');
      vi.mocked(getGenericDevCommand).mockResolvedValue({
        custom: 'node server.js',
        packageScript: null,
      });
      vi.mocked(startDevServer).mockResolvedValue({
        pty: { kill: vi.fn() } as never,
        stop: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.mocked(invoke).mockImplementation((command) => {
        if (command === 'get_reserved_port_for_window') return Promise.resolve(null) as never;
        return Promise.resolve(command === 'project_pty_owns_listener') as never;
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      const { result } = renderHook(() => useDevServer(null));
      const capture = vi.fn().mockResolvedValue(undefined);
      await act(async () => {
        await result.current.withThumbnailServer('/quiet-custom', 'project', capture);
      });

      expect(invoke).toHaveBeenCalledWith('project_pty_owns_listener', {
        windowLabel: 'main',
        projectPath: '/quiet-custom',
        port: 3100,
      });
      expect(capture).toHaveBeenCalledWith(3100);
    });

    it('releases a newly reserved port delivered after timeout without releasing a later managed owner', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { findAndReservePortWithOwnership, releaseReservedPortIfMatches } =
        await import('../lib/window');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      let resolveReservation!: (value: { port: number; newly_reserved: boolean }) => void;
      vi.mocked(findAndReservePortWithOwnership).mockReturnValue(
        new Promise((resolve) => (resolveReservation = resolve))
      );
      vi.useFakeTimers();

      const { result } = renderHook(() => useDevServer(null));
      let operation!: Promise<void>;
      act(() => {
        operation = result.current.withThumbnailServer('/late-reservation', 'project', vi.fn());
      });
      const rejection = expect(operation).rejects.toThrow('port reservation timed out');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_001);
      });
      await rejection;

      // The app opens a managed server before IPC returns. That state owns
      // cleanup, so the late timeout handler must leave its reservation alone.
      await act(async () => {
        await result.current.startServerForProject('/late-reservation', 'project', 3100, 'main');
      });
      resolveReservation({ port: 3100, newly_reserved: true });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(releaseReservedPortIfMatches).not.toHaveBeenCalled();
    });

    it('releases an ownerless reservation delivered after the thumbnail timeout', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { findAndReservePortWithOwnership, releaseReservedPortIfMatches } =
        await import('../lib/window');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      let resolveReservation!: (value: { port: number; newly_reserved: boolean }) => void;
      vi.mocked(findAndReservePortWithOwnership).mockReturnValue(
        new Promise((resolve) => (resolveReservation = resolve))
      );
      vi.useFakeTimers();

      const { result } = renderHook(() => useDevServer(null));
      let operation!: Promise<void>;
      act(() => {
        operation = result.current.withThumbnailServer('/late-ownerless', 'project', vi.fn());
      });
      const rejection = expect(operation).rejects.toThrow('port reservation timed out');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_001);
      });
      await rejection;

      resolveReservation({ port: 3101, newly_reserved: true });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(releaseReservedPortIfMatches).toHaveBeenCalledWith('/late-ownerless', 3101);
    });

    it('does not release an existing reservation borrowed by thumbnail startup', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      const { findAndReservePortWithOwnership, releaseReservedPort } =
        await import('../lib/window');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(findAndReservePortWithOwnership).mockResolvedValue({
        port: 3100,
        newly_reserved: false,
      });
      vi.mocked(startDevServer).mockImplementation((_cwd, port, _label, onOutput) => {
        onOutput?.(`  ➜  Local: http://localhost:${port}/\n`);
        return Promise.resolve({
          pty: { kill: vi.fn() } as never,
          stop: vi.fn().mockResolvedValue(undefined),
        } as never);
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));

      const { result } = renderDevServerHook(() => useDevServer(null));
      await act(async () => {
        await result.current.withThumbnailServer('/borrowed', 'project', vi.fn());
      });

      expect(findAndReservePortWithOwnership).toHaveBeenCalledOnce();
      expect(releaseReservedPort).not.toHaveBeenCalled();
    });

    it('stops preflight when force-static metadata lookup exhausts the readiness budget', async () => {
      const { getForceStaticServe } = await import('../lib/project');
      const { findAndReservePortWithOwnership } = await import('../lib/window');
      vi.mocked(getForceStaticServe).mockReturnValue(new Promise<boolean>(() => {}));
      vi.useFakeTimers();

      const { result } = renderHook(() => useDevServer(null));
      let operation!: Promise<void>;
      act(() => {
        operation = result.current.withThumbnailServer('/slow-metadata', 'project', vi.fn());
      });
      const rejection = expect(operation).rejects.toThrow('static-serve lookup timed out');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      await rejection;

      expect(findAndReservePortWithOwnership).not.toHaveBeenCalled();
    });

    it('stops its temporary server when the readiness deadline expires', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      const { startDevServer } = await import('../lib/project');
      const stop = vi.fn().mockResolvedValue(undefined);
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      vi.mocked(startDevServer).mockResolvedValue({
        pty: { kill: vi.fn() } as never,
        stop,
      } as never);
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('not ready')));
      vi.useFakeTimers();

      const { result } = renderDevServerHook(() => useDevServer(null));
      const capture = vi.fn().mockResolvedValue(undefined);

      await act(async () => {
        const operation = result.current.withThumbnailServer(
          '/path/to/project',
          'project',
          capture
        );
        const rejection = expect(operation).rejects.toThrow('did not become ready');
        await vi.runAllTimersAsync();
        await rejection;
      });

      expect(capture).not.toHaveBeenCalled();
      expect(stop).toHaveBeenCalledOnce();
    });
  });

  describe('unexpected dev-server exit (issue #161)', () => {
    /** Mock a dev-server handle whose pty exposes onExit, capturing the exit
     *  watcher's callback so tests can simulate an external death. */
    async function mockDevServerWithExit() {
      const { detectProjectType } = await import('../lib/static-server');
      const project = await import('../lib/project');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');
      const captured: { exitCb?: (e: { exitCode: number }) => void } = {};
      vi.mocked(project.startDevServer).mockResolvedValue({
        pty: {
          kill: vi.fn(),
          onExit: (cb: (e: { exitCode: number }) => void) => {
            captured.exitCb = cb;
            return { dispose: vi.fn() };
          },
        },
        stop: vi.fn().mockResolvedValue(undefined),
      } as never);
      return captured;
    }

    it('records the exit when the process dies externally; a respawn clears it', async () => {
      const captured = await mockDevServerWithExit();
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'p', 3000, 'main');
      });
      expect(result.current.devServerUnexpectedExit).toBeNull();
      expect(result.current.isServerRunning('/path/to/project')).toBe(true);

      // External death — e.g. an agent in the terminal kills the port.
      act(() => {
        captured.exitCb?.({ exitCode: 137 });
      });
      expect(result.current.devServerUnexpectedExit).toMatchObject({ exitCode: 137 });
      expect(result.current.isServerRunning('/path/to/project')).toBe(false);

      // A fresh spawn supersedes the record.
      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'p', 3000, 'main');
      });
      expect(result.current.devServerUnexpectedExit).toBeNull();
      expect(result.current.isServerRunning('/path/to/project')).toBe(true);
    });

    it('does not record an exit for a stop Ship Studio initiated', async () => {
      const captured = await mockDevServerWithExit();
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'p', 3000, 'main');
      });
      await act(async () => {
        await result.current.stopServer('/path/to/project');
      });
      // The PTY's exit event fires after our own kill — must NOT be flagged.
      act(() => {
        captured.exitCb?.({ exitCode: 0 });
      });
      expect(result.current.devServerUnexpectedExit).toBeNull();
    });

    it('a restart clears the record before respawning', async () => {
      const captured = await mockDevServerWithExit();
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      await act(async () => {
        await result.current.startServerForProject('/path/to/project', 'p', 3000, 'main');
      });
      act(() => {
        captured.exitCb?.({ exitCode: 1 });
      });
      expect(result.current.devServerUnexpectedExit).not.toBeNull();

      await act(async () => {
        await result.current.handleRestartDevServer('/path/to/project');
      });
      expect(result.current.devServerUnexpectedExit).toBeNull();
      expect(result.current.isServerRunning('/path/to/project')).toBe(true);
    });
  });

  describe('restart that outruns its spawn budget (issue #906)', () => {
    it('says so, and stops the server if the spawn lands after all', async () => {
      const project = await import('../lib/project');
      let resolveSpawn!: (handle: never) => void;
      vi.mocked(project.startDevServer).mockImplementationOnce(
        () =>
          new Promise<never>((resolve) => {
            resolveSpawn = resolve;
          })
      );
      const stopLate = vi.fn().mockResolvedValue(undefined);
      const path = '/path/to/project';
      const { result } = renderDevServerHook(() => useDevServer(path));

      vi.useFakeTimers();
      try {
        let restart!: Promise<void>;
        await act(async () => {
          restart = result.current.handleRestartDevServer(path);
          await vi.waitFor(() => expect(project.startDevServer).toHaveBeenCalledOnce());
          await vi.advanceTimersByTimeAsync(30_000);
          await restart;
        });

        expect(toast.showToast).toHaveBeenCalledWith(
          expect.stringContaining("didn't come back"),
          'error'
        );
        expect(result.current.isServerRunning(path)).toBe(false);

        // The PTY finally comes up. Nothing owns it, so it must not be left
        // running on the port behind a preview that says it's stopped.
        await act(async () => {
          resolveSpawn({ pty: { kill: vi.fn() }, stop: stopLate } as never);
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(stopLate).toHaveBeenCalledOnce();
        expect(result.current.isServerRunning(path)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('stopServer', () => {
    it('stops a process whose start resolves after Stop was clicked', async () => {
      const project = await import('../lib/project');
      const { detectProjectType } = await import('../lib/static-server');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');

      let resolveStart!: (handle: never) => void;
      const pendingStart = new Promise<never>((resolve) => {
        resolveStart = resolve;
      });
      vi.mocked(project.startDevServer).mockImplementationOnce(() => pendingStart);

      const stopHandle = vi.fn().mockResolvedValue(undefined);
      const handle = {
        pty: { kill: vi.fn() },
        stop: stopHandle,
      } as never;
      const path = '/path/to/project';
      const { result } = renderDevServerHook(() => useDevServer(path));

      let startPromise!: Promise<unknown>;
      await act(async () => {
        startPromise = result.current.startServerForProject(path, 'project', 3000, 'main');
        await vi.waitFor(() => expect(project.startDevServer).toHaveBeenCalledOnce());
      });

      let stopPromise!: Promise<void>;
      act(() => {
        stopPromise = result.current.stopServer(path);
      });
      let processStopFinished = false;
      void stopPromise.then(() => {
        processStopFinished = true;
      });
      await Promise.resolve();
      expect(processStopFinished).toBe(false);

      await act(async () => {
        resolveStart(handle);
        await Promise.all([startPromise, stopPromise]);
      });

      expect(stopHandle).toHaveBeenCalledOnce();
      expect(result.current.isServerRunning(path)).toBe(false);
    });

    it('stops a static server whose start resolves after Stop was clicked', async () => {
      const { detectProjectType, startStaticServer, stopStaticServer } =
        await import('../lib/static-server');
      vi.mocked(detectProjectType).mockResolvedValue('statichtml');

      let resolveStart!: (port: number) => void;
      const pendingStart = new Promise<number>((resolve) => {
        resolveStart = resolve;
      });
      vi.mocked(startStaticServer).mockImplementationOnce(() => pendingStart);

      const path = '/path/to/static-project';
      const { result } = renderDevServerHook(() => useDevServer(path));

      let startPromise!: Promise<unknown>;
      await act(async () => {
        startPromise = result.current.startServerForProject(path, 'project', 3000, 'main');
        await vi.waitFor(() => expect(startStaticServer).toHaveBeenCalledOnce());
      });

      let stopPromise!: Promise<void>;
      act(() => {
        stopPromise = result.current.stopServer(path);
      });
      let staticStopFinished = false;
      void stopPromise.then(() => {
        staticStopFinished = true;
      });
      await Promise.resolve();
      expect(staticStopFinished).toBe(false);

      await act(async () => {
        resolveStart(9090);
        await Promise.all([startPromise, stopPromise]);
      });

      expect(stopStaticServer).toHaveBeenCalledWith('main', path);
      expect(result.current.isServerRunning(path)).toBe(false);
    });

    it('keeps the last-known project type so the Preview tab survives a stop', async () => {
      const { result } = renderDevServerHook(() => useDevServer('/path/to/project'));

      act(() => {
        result.current.setProjectType('nextjs');
      });

      await act(async () => {
        await result.current.stopServer();
      });

      // Live state is dropped (isServerRunning false), but the scalar view
      // falls back to the last-known type — this is what keeps hasPreview
      // (and therefore the Preview tab) true while nothing is running.
      expect(result.current.isServerRunning('/path/to/project')).toBe(false);
      expect(result.current.projectType).toBe('nextjs');
    });
  });

  describe('per-project state (Slice 3)', () => {
    it('starting a server for one path leaves another path untouched', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');

      // Hook's "current" project is /a — scalars read from /a's slot.
      const { result, rerender } = renderHook(
        ({ path }: { path: string | null }) => useDevServer(path),
        { initialProps: { path: '/a' } }
      );

      await act(async () => {
        await result.current.startServerForProject('/a', 'a', 3001, 'main');
      });
      await act(async () => {
        await result.current.startServerForProject('/b', 'b', 3002, 'main');
      });

      expect(result.current.isServerRunning('/a')).toBe(true);
      expect(result.current.isServerRunning('/b')).toBe(true);

      // Stop /a; /b's handle should survive.
      await act(async () => {
        await result.current.stopServer('/a');
      });
      expect(result.current.isServerRunning('/a')).toBe(false);
      expect(result.current.isServerRunning('/b')).toBe(true);

      // Switch the "current" view to /b and confirm its scalars are visible.
      rerender({ path: '/b' });
      expect(result.current.devServerPort).toBe(3002);
      expect(result.current.projectType).toBe('nextjs');
    });

    it('stopAllServers reaps every live handle', async () => {
      const { detectProjectType } = await import('../lib/static-server');
      vi.mocked(detectProjectType).mockResolvedValue('nextjs');

      const { result } = renderDevServerHook(() => useDevServer('/a'));

      await act(async () => {
        await result.current.startServerForProject('/a', 'a', 3001, 'main');
        await result.current.startServerForProject('/b', 'b', 3002, 'main');
        await result.current.startServerForProject('/c', 'c', 3003, 'main');
      });

      expect(result.current.isServerRunning('/a')).toBe(true);
      expect(result.current.isServerRunning('/b')).toBe(true);
      expect(result.current.isServerRunning('/c')).toBe(true);

      await act(async () => {
        await result.current.stopAllServers();
      });

      expect(result.current.isServerRunning('/a')).toBe(false);
      expect(result.current.isServerRunning('/b')).toBe(false);
      expect(result.current.isServerRunning('/c')).toBe(false);
    });
  });
});

describe('isProbeLine', () => {
  it('matches a Next.js style GET / line', () => {
    expect(isProbeLine('GET / 200 in 2ms')).toBe(true);
  });

  it('matches a HEAD / probe', () => {
    expect(isProbeLine('HEAD / 304')).toBe(true);
  });

  it('matches a bracket-status timestamp format', () => {
    expect(isProbeLine('17:49:56 [200] / 4ms')).toBe(true);
  });

  it('matches a 304 bracket-status', () => {
    expect(isProbeLine('17:49:56 [304] / 1ms')).toBe(true);
  });

  it('matches an Apache / morgan combined log', () => {
    expect(isProbeLine('127.0.0.1 - - [29/Apr/2026:10:00:00] "GET / HTTP/1.1" 200 -')).toBe(true);
  });

  it('strips ANSI escape sequences before matching', () => {
    expect(isProbeLine('\x1b[32mGET / 200\x1b[0m in 2ms')).toBe(true);
  });

  it('does not match a request to a different path', () => {
    expect(isProbeLine('GET /api/foo 200 in 2ms')).toBe(false);
    expect(isProbeLine('GET /favicon.ico 304')).toBe(false);
  });

  it('does not match narrative log lines that contain "GET /"', () => {
    expect(isProbeLine('Last request was GET / 200')).toBe(false);
    expect(isProbeLine('Cannot GET / on this server')).toBe(false);
  });

  it('does not match a different method', () => {
    expect(isProbeLine('POST / 200')).toBe(false);
  });

  it('does not match an empty or whitespace-only line', () => {
    expect(isProbeLine('')).toBe(false);
    expect(isProbeLine('   ')).toBe(false);
  });
});

describe('filterProbeChunk', () => {
  it('drops a single complete probe line', () => {
    const result = filterProbeChunk('', 'GET / 200 in 2ms\n');
    expect(result.kept).toBe('');
    expect(result.pending).toBe('');
  });

  it('keeps a non-probe line', () => {
    const result = filterProbeChunk('', 'GET /api/foo 200 in 2ms\n');
    expect(result.kept).toBe('GET /api/foo 200 in 2ms\n');
    expect(result.pending).toBe('');
  });

  it('keeps a real line and drops a probe line in the same chunk', () => {
    const chunk = 'GET /api/foo 200\nGET / 200\nGET /bar 200\n';
    const result = filterProbeChunk('', chunk);
    expect(result.kept).toBe('GET /api/foo 200\nGET /bar 200\n');
    expect(result.pending).toBe('');
  });

  it('buffers an incomplete trailing line as pending', () => {
    const result = filterProbeChunk('', 'GET /api/foo');
    expect(result.kept).toBe('');
    expect(result.pending).toBe('GET /api/foo');
  });

  it('joins a probe line split across two chunks and drops it', () => {
    const first = filterProbeChunk('', 'GET /');
    expect(first.kept).toBe('');
    expect(first.pending).toBe('GET /');

    const second = filterProbeChunk(first.pending, ' 200 in 2ms\n');
    expect(second.kept).toBe('');
    expect(second.pending).toBe('');
  });

  it('joins a real line split across two chunks and keeps it', () => {
    const first = filterProbeChunk('', 'GET /api');
    expect(first.kept).toBe('');
    expect(first.pending).toBe('GET /api');

    const second = filterProbeChunk(first.pending, '/foo 200\n');
    expect(second.kept).toBe('GET /api/foo 200\n');
    expect(second.pending).toBe('');
  });

  it('preserves the trailing newline when only probe lines are present', () => {
    const result = filterProbeChunk('', 'GET / 200\nGET / 304\n');
    expect(result.kept).toBe('');
    expect(result.pending).toBe('');
  });

  it('does not filter narrative log lines that mention GET /', () => {
    const result = filterProbeChunk('', 'Last request was GET / 200\n');
    expect(result.kept).toBe('Last request was GET / 200\n');
    expect(result.pending).toBe('');
  });

  it('handles an empty chunk', () => {
    const result = filterProbeChunk('', '');
    expect(result.kept).toBe('');
    expect(result.pending).toBe('');
  });

  it('strips probe lines wrapped in ANSI color codes', () => {
    const chunk = '\x1b[32mGET / 200\x1b[0m in 2ms\n';
    const result = filterProbeChunk('', chunk);
    expect(result.kept).toBe('');
    expect(result.pending).toBe('');
  });
});
