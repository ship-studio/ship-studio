/**
 * Tests for the auto-capture consent gate (#160).
 *
 * The background thumbnail capture must never trigger the macOS
 * "record screen content" prompt without context:
 * - first run (never asked) → defer the capture and show the explainer
 * - opted out → never capture
 * - allowed → capture proceeds
 * - permission-denial failure → persist the opt-out, stop retrying
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { RefObject } from 'react';
import { useScreenshotManagement } from './useScreenshotManagement';
import type { PreviewHandle } from '../components/preview/Preview';
import { getThumbnailsEnabled, setThumbnailsEnabled } from '../lib/settings';
import { getProjectChangeFingerprint } from '../lib/ide';

const invokeMock = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

vi.mock('../lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../lib/analytics', () => ({
  trackEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../lib/settings', () => ({
  getThumbnailsEnabled: vi.fn(),
  setThumbnailsEnabled: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../lib/ide', () => ({
  getProjectChangeFingerprint: vi.fn(),
}));

const PROJECT = '/Users/test/ShipStudio/demo';

function makeParams() {
  return {
    previewRef: {
      current: { isServerReady: () => true },
    } as unknown as RefObject<PreviewHandle | null>,
    devServerPort: 3000,
    pasteToActiveTerminal: vi.fn(),
    currentProjectPathRef: { current: PROJECT } as unknown as RefObject<string | null>,
    withThumbnailServer: vi.fn(
      async (
        _projectPath: string,
        _projectName: string,
        capture: (port: number) => Promise<void>
      ) => capture(3101)
    ),
  };
}

/** Fire the preview-ready signal and run past the 8s capture delay. */
async function triggerAutoCapture(result: { current: ReturnType<typeof useScreenshotManagement> }) {
  act(() => {
    result.current.handlePreviewReady(PROJECT);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(8_000);
  });
}

describe('useScreenshotManagement auto-capture consent gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    invokeMock.mockResolvedValue('/thumb.png');
    vi.mocked(getProjectChangeFingerprint).mockResolvedValue('fingerprint-1');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('first run: defers the capture and shows the explainer instead', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(null);
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));

    await triggerAutoCapture(result);

    expect(invokeMock).not.toHaveBeenCalled();
    expect(result.current.showThumbnailConsent).toBe(true);
  });

  it('opted out: never captures and never asks again', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(false);
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));

    await triggerAutoCapture(result);

    expect(invokeMock).not.toHaveBeenCalled();
    expect(result.current.showThumbnailConsent).toBe(false);
  });

  it('loads the project root even with an unobstructed mobile preview', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    const iframe = document.createElement('iframe');
    iframe.className = 'preview-iframe';
    iframe.getBoundingClientRect = () => new DOMRect(0, 0, 375, 600);
    document.body.appendChild(iframe);
    const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => iframe,
    });
    try {
      const { result } = renderHook(() => useScreenshotManagement(makeParams()));
      await triggerAutoCapture(result);

      expect(invokeMock).toHaveBeenCalledExactlyOnceWith('capture_project_thumbnail', {
        projectPath: PROJECT,
        url: 'http://localhost:3000',
      });
    } finally {
      iframe.remove();
      if (original) Object.defineProperty(document, 'elementFromPoint', original);
      else Reflect.deleteProperty(document, 'elementFromPoint');
    }
  });

  it('allowed: capture proceeds without asking', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));

    await triggerAutoCapture(result);

    expect(result.current.showThumbnailConsent).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith('capture_project_thumbnail', {
      projectPath: PROJECT,
      url: 'http://localhost:3000',
    });
  });

  it('starts a verified server, captures the project root, and returns the refreshed image', async () => {
    const previousThumbnail = 'data:image/png;base64,old';
    const refreshedThumbnail = 'data:image/png;base64,new';
    let thumbnailReads = 0;
    invokeMock.mockImplementation((cmd) => {
      if (cmd === 'get_project_thumbnail') {
        thumbnailReads += 1;
        return Promise.resolve(thumbnailReads === 1 ? previousThumbnail : refreshedThumbnail);
      }
      return Promise.resolve('/thumb.png');
    });
    const params = makeParams();
    const { result } = renderHook(() => useScreenshotManagement(params));
    let captureResult: { thumbnailData: string | null; changed: boolean } | null = null;

    await act(async () => {
      captureResult = await result.current.regenerateProjectThumbnail('/hot/project', 'hot');
    });

    expect(invokeMock).toHaveBeenNthCalledWith(1, 'get_project_thumbnail', {
      projectPath: '/hot/project',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'capture_project_thumbnail', {
      projectPath: '/hot/project',
      url: 'http://localhost:3101',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'get_project_thumbnail', {
      projectPath: '/hot/project',
    });
    expect(params.withThumbnailServer).toHaveBeenCalledWith(
      '/hot/project',
      'hot',
      expect.any(Function)
    );
    expect(captureResult).toEqual({ thumbnailData: refreshedThumbnail, changed: true });
    expect(result.current.isRegeneratingThumbnail).toBe(false);
    expect(getThumbnailsEnabled).not.toHaveBeenCalled();
  });

  it('reports an unchanged image without claiming a custom thumbnail was regenerated', async () => {
    const customThumbnail = 'data:image/png;base64,custom';
    invokeMock.mockImplementation((cmd) =>
      Promise.resolve(cmd === 'get_project_thumbnail' ? customThumbnail : '/thumb.png')
    );
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));
    let captureResult: { thumbnailData: string | null; changed: boolean } | null = null;

    await act(async () => {
      captureResult = await result.current.regenerateProjectThumbnail(PROJECT, 'demo');
    });

    expect(captureResult).toEqual({ thumbnailData: customThumbnail, changed: false });
    expect(invokeMock).toHaveBeenCalledWith('capture_project_thumbnail', {
      projectPath: PROJECT,
      url: 'http://localhost:3101',
    });
  });

  it('keeps the busy state through server cleanup after reloading the image', async () => {
    let finishCleanup: (() => void) | undefined;
    const params = makeParams();
    params.withThumbnailServer = vi.fn(async (_path, _name, capture) => {
      await capture(3200);
      await new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
    });
    const { result } = renderHook(() => useScreenshotManagement(params));
    let capture: Promise<unknown> | undefined;

    act(() => {
      capture = result.current.regenerateProjectThumbnail(PROJECT, 'demo');
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(invokeMock).toHaveBeenCalledWith('get_project_thumbnail', { projectPath: PROJECT });
    expect(result.current.regeneratingThumbnailProjectPath).toBe(PROJECT);
    expect(result.current.isRegeneratingThumbnail).toBe(true);

    await act(async () => {
      finishCleanup?.();
      await capture;
    });
    expect(result.current.isRegeneratingThumbnail).toBe(false);
  });

  it('refreshes recurring captures when the project fingerprint changes', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));
    act(() => result.current.startScreenshotInterval(PROJECT));

    await triggerAutoCapture(result);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);

    vi.mocked(getProjectChangeFingerprint).mockResolvedValueOnce('fingerprint-1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);

    vi.mocked(getProjectChangeFingerprint).mockResolvedValueOnce('fingerprint-2');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    });
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(getProjectChangeFingerprint).toHaveBeenCalledWith(PROJECT);
  });

  it('retries on a later schedule when the first capture never established a fingerprint', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    invokeMock.mockRejectedValue('temporary capture failure');
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));
    act(() => result.current.startScreenshotInterval(PROJECT));

    await triggerAutoCapture(result);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(invokeMock).toHaveBeenCalledTimes(5);

    invokeMock.mockResolvedValue('/thumb.png');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    });
    expect(invokeMock).toHaveBeenCalledTimes(6);
  });

  it('resumes through the same freshness check after the window becomes visible', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));
    act(() => result.current.startScreenshotInterval(PROJECT));
    await triggerAutoCapture(result);

    const originalHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    try {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      });
      expect(invokeMock).toHaveBeenCalledTimes(1);

      vi.mocked(getProjectChangeFingerprint).mockResolvedValueOnce('fingerprint-2');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      });
      expect(invokeMock).toHaveBeenCalledTimes(2);
    } finally {
      if (originalHidden) Object.defineProperty(document, 'hidden', originalHidden);
      else Reflect.deleteProperty(document, 'hidden');
    }
  });

  it('discards a fingerprint result after the active project session changes', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValueOnce(null);
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));
    act(() => result.current.startScreenshotInterval(PROJECT));
    await triggerAutoCapture(result);
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    await act(async () => {
      await result.current.resolveThumbnailConsent(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);

    let resolveFingerprint: ((fingerprint: string) => void) | undefined;
    vi.mocked(getProjectChangeFingerprint).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFingerprint = resolve;
      })
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    });

    act(() => result.current.clearScreenshotInterval());
    act(() => {
      resolveFingerprint?.('fingerprint-2');
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('"Allow thumbnails": persists opt-in and runs the deferred capture', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValueOnce(null);
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));

    await triggerAutoCapture(result);
    expect(result.current.showThumbnailConsent).toBe(true);

    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    await act(async () => {
      await result.current.resolveThumbnailConsent(true);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(setThumbnailsEnabled).toHaveBeenCalledWith(true);
    expect(result.current.showThumbnailConsent).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith('capture_project_thumbnail', {
      projectPath: PROJECT,
      url: 'http://localhost:3000',
    });
  });

  it('"No thumbnails": persists opt-out and does not capture', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValueOnce(null);
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));

    await triggerAutoCapture(result);

    vi.mocked(getThumbnailsEnabled).mockResolvedValue(false);
    await act(async () => {
      await result.current.resolveThumbnailConsent(false);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(setThumbnailsEnabled).toHaveBeenCalledWith(false);
    expect(result.current.showThumbnailConsent).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('dismissing the explainer defers for the session instead of nagging', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(null);
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));

    await triggerAutoCapture(result);
    expect(result.current.showThumbnailConsent).toBe(true);

    act(() => {
      result.current.dismissThumbnailConsent();
    });

    // Next scheduled capture (e.g. the 5-minute interval) stays silent.
    await triggerAutoCapture(result);
    expect(result.current.showThumbnailConsent).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(setThumbnailsEnabled).not.toHaveBeenCalled();
  });

  it('permission-denial failure: persists opt-out and stops retrying', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    invokeMock.mockRejectedValue('Screen recording permission denied by TCC');
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));

    await triggerAutoCapture(result);

    expect(setThumbnailsEnabled).toHaveBeenCalledWith(false);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Past the retry delay: no second attempt was scheduled.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('unknown port: skips capture instead of guessing a fallback', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    const { result } = renderHook(() =>
      useScreenshotManagement({ ...makeParams(), devServerPort: null })
    );

    await triggerAutoCapture(result);

    // No capture and no consent prompt — a guessed port could screenshot a
    // different project's server into this project's thumbnail.
    expect(invokeMock).not.toHaveBeenCalled();
    expect(result.current.showThumbnailConsent).toBe(false);
  });

  it('captures with the port current at capture time, not schedule time', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    const base = makeParams();
    let port: number | null = 3100;
    const { result, rerender } = renderHook(() =>
      useScreenshotManagement({ ...base, devServerPort: port })
    );

    act(() => {
      result.current.handlePreviewReady(PROJECT);
    });

    // The dev server announces it actually bound a different port while the
    // 8s capture delay is pending.
    port = 3101;
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });

    expect(invokeMock).toHaveBeenCalledWith('capture_project_thumbnail', {
      projectPath: PROJECT,
      url: 'http://localhost:3101',
    });
  });

  it('non-denial failure keeps the retry behavior', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    invokeMock.mockRejectedValue('Dev server not responding, skipping thumbnail capture');
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));

    await triggerAutoCapture(result);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Retry fires after the 3s delay and thumbnails stay enabled.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(setThumbnailsEnabled).not.toHaveBeenCalled();
  });

  it('missing project folder: stops retrying on the NotFound wording too', async () => {
    // Issue #750: the backend reports a vanished project folder with this
    // message, not only the validate_project_path one — retrying it can never
    // succeed, so the schedule must stop instead of burning all five attempts.
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    invokeMock.mockRejectedValue(
      "The folder '/Users/test/ShipStudio/demo' no longer exists — it may have been moved, renamed, or deleted outside Ship Studio"
    );
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));

    await triggerAutoCapture(result);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('expected failure after all retries warns instead of filing a bug (#969)', async () => {
    vi.mocked(getThumbnailsEnabled).mockResolvedValue(true);
    const error = {
      type: 'Other',
      expected: true,
      message:
        "The capture browser finished without writing a screenshot at <project>\\.shipstudio\\thumbnail_raw.png — the page probably didn't render in time (the dev server may still be compiling), or security software blocked the file write. The thumbnail will be retried automatically.",
    };
    invokeMock.mockRejectedValue(error);
    const { result } = renderHook(() => useScreenshotManagement(makeParams()));

    await triggerAutoCapture(result);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    const { logger } = await import('../lib/logger');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      'Failed to capture thumbnail after retries',
      { error, attempts: 5 }
    );
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(vi.mocked(logger.error)).not.toHaveBeenCalled();
  });
});
