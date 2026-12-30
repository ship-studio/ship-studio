/**
 * Issue #1083: Undo/Redo on a project whose folder was moved, renamed or
 * deleted outside Ship Studio is a by-design state the backend classifies
 * Expected. The toast still shows, but must not be filed as a bug.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useSnapshots } from './useSnapshots';
import * as snapshots from '../lib/snapshots';
import { usePolling } from './usePolling';

vi.mock('../lib/snapshots', () => ({
  startWatching: vi.fn().mockResolvedValue(undefined),
  stopWatching: vi.fn().mockResolvedValue(undefined),
  getStatus: vi.fn(),
  undo: vi.fn(),
  redo: vi.fn(),
}));

vi.mock('./useWindowFocused', () => ({ useWindowFocused: () => false }));
vi.mock('./usePolling', () => ({ usePolling: vi.fn() }));

const FOLDER_GONE =
  "The folder '<project>' no longer exists — it may have been moved, renamed, or deleted outside Ship Studio";

describe('useSnapshots undo/redo failure toasts (#1083)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(snapshots.getStatus).mockResolvedValue({
      watching: true,
      can_undo: true,
      can_redo: true,
      is_git_repo: true,
      history_size: 1,
      cursor: 0,
      files_changed: [],
    });
  });

  it.each([
    ['undo', 'Undo'],
    ['redo', 'Redo'],
  ] as const)('marks a gone-folder %s failure as expected', async (action, verb) => {
    vi.mocked(snapshots[action]).mockRejectedValue({
      type: 'Other',
      message: FOLDER_GONE,
      expected: true,
    });
    const showToast = vi.fn();
    const { result } = renderHook(() => useSnapshots('/tmp/project', showToast));

    await act(async () => {
      await result.current[action]();
    });

    expect(showToast).toHaveBeenCalledWith(`${verb} failed: ${FOLDER_GONE}`, 'error', undefined, {
      expected: true,
    });
  });

  it('still reports an unclassified undo failure', async () => {
    vi.mocked(snapshots.undo).mockRejectedValue({ type: 'Other', message: 'Something broke' });
    const showToast = vi.fn();
    const { result } = renderHook(() => useSnapshots('/tmp/project', showToast));

    await act(async () => {
      await result.current.undo();
    });

    expect(showToast).toHaveBeenCalledWith('Undo failed: Something broke', 'error', undefined, {
      expected: false,
    });
  });
});

describe('useSnapshots polling updates', () => {
  it('skips renders for identical toolbar flags and updates when a flag changes', async () => {
    vi.mocked(usePolling).mockClear();
    vi.mocked(snapshots.startWatching).mockReturnValueOnce(new Promise(() => {}));
    vi.mocked(snapshots.getStatus).mockImplementation(() =>
      Promise.resolve({
        watching: true,
        can_undo: false,
        can_redo: false,
        is_git_repo: false,
        history_size: 0,
        cursor: 0,
        files_changed: [],
      })
    );

    let renderCount = 0;
    const showToast = vi.fn();
    const { result } = renderHook(() => {
      renderCount += 1;
      return useSnapshots('/tmp/project', showToast);
    });
    const poll = vi.mocked(usePolling).mock.calls[0][0];

    await act(async () => await poll());
    await act(async () => await poll());
    await act(async () => await poll());

    expect(renderCount).toBe(1);

    vi.mocked(snapshots.getStatus).mockImplementation(() =>
      Promise.resolve({
        watching: true,
        can_undo: true,
        can_redo: false,
        is_git_repo: true,
        history_size: 1,
        cursor: 1,
        files_changed: ['src/App.tsx'],
      })
    );

    await act(async () => {
      await poll();
    });

    expect(renderCount).toBe(2);
    expect(result.current.canUndo).toBe(true);
    expect(result.current.isGitRepo).toBe(true);
  });
});
