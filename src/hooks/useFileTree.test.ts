/**
 * Code-tab file-tree + inline-editing state.
 *
 * Focus: the behaviors that carried real bugs — the discard-confirmation guard
 * (a switch/toggle-off must NOT drop the dirty buffer until confirmed; this
 * replaced a `window.confirm` that Tauri's webview made non-blocking), the
 * persisted global edit-mode opt-in, the ⌘S-on-clean no-op, and auto-entering
 * edit mode for editable files only. Only the lib/code Tauri wrappers are mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { FileContent } from '../lib/code';

vi.mock('../lib/code', async (importActual) => {
  const actual = await importActual<typeof import('../lib/code')>();
  return {
    ...actual,
    listProjectFiles: vi.fn().mockResolvedValue([]),
    readProjectFile: vi.fn(),
    saveProjectFile: vi.fn().mockResolvedValue(undefined),
    buildFileTree: vi.fn(() => []),
  };
});

vi.mock('../lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

// saveFile fires a 'code_file_saved' event; keep it off the real Tauri IPC.
vi.mock('../lib/analytics', () => ({ trackEvent: vi.fn().mockResolvedValue(undefined) }));

import { useFileTree } from './useFileTree';
import { listProjectFiles, readProjectFile, saveProjectFile } from '../lib/code';
import { logger } from '../lib/logger';

type Fn = ReturnType<typeof vi.fn>;
const EDIT_KEY = 'shipstudio:code-edit-mode';

const file = (over: Partial<FileContent> = {}): FileContent => ({
  content: 'hello',
  isBinary: false,
  isTruncated: false,
  size: 5,
  language: 'typescript',
  ...over,
});

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

/** Render the hook (settling the async tree-load on mount); if `editMode`, seed
 *  the persisted opt-in before mount. */
async function setup(editMode = false) {
  if (editMode) localStorage.setItem(EDIT_KEY, '1');
  const hook = renderHook(() => useFileTree('/proj'));
  await act(async () => {
    await flush();
  });
  return hook;
}

/** Select a file and let the (async) read + auto-enter effect settle. */
async function open(
  result: { current: ReturnType<typeof useFileTree> },
  path: string,
  content: FileContent
) {
  (readProjectFile as Fn).mockResolvedValue(content);
  await act(async () => {
    result.current.selectFile(path);
    await flush();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  (saveProjectFile as Fn).mockResolvedValue(undefined);
  localStorage.clear();
});

describe('useFileTree — edit mode persistence', () => {
  it('restores editModeEnabled from localStorage', async () => {
    const { result } = await setup(true);
    expect(result.current.editModeEnabled).toBe(true);
  });

  it('defaults to off when nothing is persisted', async () => {
    const { result } = await setup(false);
    expect(result.current.editModeEnabled).toBe(false);
  });

  it('setEditMode persists the choice app-wide', async () => {
    const { result } = await setup(false);
    act(() => result.current.setEditMode(true));
    expect(result.current.editModeEnabled).toBe(true);
    expect(localStorage.getItem(EDIT_KEY)).toBe('1');
    act(() => result.current.setEditMode(false));
    expect(result.current.editModeEnabled).toBe(false);
    expect(localStorage.getItem(EDIT_KEY)).toBe('0');
  });
});

describe('useFileTree — auto-enter edit mode', () => {
  it('opens an editable file straight into the editor when edit mode is on', async () => {
    const { result } = await setup(true);
    await open(result, 'a.ts', file({ content: 'abc' }));
    expect(result.current.isEditing).toBe(true);
    expect(result.current.draft).toBe('abc');
  });

  it('leaves binary and truncated files read-only', async () => {
    const { result } = await setup(true);
    await open(result, 'img.png', file({ isBinary: true }));
    expect(result.current.isEditing).toBe(false);

    await open(result, 'huge.log', file({ isTruncated: true }));
    expect(result.current.isEditing).toBe(false);
  });

  it('stays read-only when edit mode is off', async () => {
    const { result } = await setup(false);
    await open(result, 'a.ts', file());
    expect(result.current.isEditing).toBe(false);
  });
});

describe('useFileTree — source reveals', () => {
  it('opens a readable source file that is absent from the project tree', async () => {
    const { result } = await setup();
    (readProjectFile as Fn).mockResolvedValue(file({ content: 'body { color: red; }' }));

    await act(async () => {
      expect(result.current.revealFile('src/ignored.css')).toBe(true);
      await flush();
    });

    expect(result.current.selectedFilePath).toBe('src/ignored.css');
    expect(readProjectFile).toHaveBeenCalledWith('/proj', 'src/ignored.css');
    expect(result.current.fileContent?.content).toBe('body { color: red; }');
  });
});

describe('useFileTree — saveFile', () => {
  it('writes the draft to disk when dirty', async () => {
    const { result } = await setup(true);
    await open(result, 'a.ts', file({ content: 'abc' }));
    await act(async () => {
      result.current.updateDraft('abcX');
      await flush();
    });
    let ret: Awaited<ReturnType<typeof result.current.saveFile>> | undefined;
    await act(async () => {
      ret = await result.current.saveFile();
    });
    expect(saveProjectFile).toHaveBeenCalledWith('/proj', 'a.ts', 'abcX');
    expect(ret).toBe('saved');
  });

  it('shares one in-flight save across repeated save requests', async () => {
    let finishSave!: () => void;
    (saveProjectFile as Fn).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishSave = resolve;
      })
    );
    const { result } = await setup(true);
    await open(result, 'a.ts', file({ content: 'abc' }));
    act(() => result.current.updateDraft('abcX'));

    let first!: Promise<Awaited<ReturnType<typeof result.current.saveFile>>>;
    let second!: Promise<Awaited<ReturnType<typeof result.current.saveFile>>>;
    act(() => {
      first = result.current.saveFile();
      second = result.current.saveFile();
    });
    expect(saveProjectFile).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    await act(async () => {
      finishSave();
      await first;
    });
  });

  it('blocks saves during a move and remaps the current selection without discarding its draft', async () => {
    const { result } = await setup(true);
    await open(result, 'src/a.ts', file({ content: 'abc' }));
    expect(result.current.beginEntryMove('src')).toBe(true);
    await open(result, 'src/b.ts', file({ content: 'new file' }));
    expect(result.current.selectedFilePath).toBe('src/a.ts');
    act(() => result.current.updateDraft('abcX'));
    expect(await result.current.saveFile()).toEqual({
      error: 'Wait for the file operation to finish before saving.',
    });
    act(() => result.current.remapSelectedEntry('src', 'archive'));
    expect(result.current.selectedFilePath).toBe('archive/a.ts');
    expect(result.current.draft).toBe('abcX');
    expect(result.current.isDirty).toBe(true);
    act(() => result.current.endEntryMove('src'));
  });

  it('does not let an async move replace a newer unrelated selection', async () => {
    const { result } = await setup(true);
    await open(result, 'src/a.ts', file({ content: 'abc' }));
    expect(result.current.beginEntryMove('src')).toBe(true);
    await open(result, 'other.ts', file({ content: 'other' }));
    act(() => result.current.remapSelectedEntry('src', 'archive'));
    expect(result.current.selectedFilePath).toBe('other.ts');
    act(() => result.current.endEntryMove('src'));
  });

  it('no-ops on a clean buffer (the ⌘S-on-unchanged guard)', async () => {
    const { result } = await setup(true);
    await open(result, 'a.ts', file({ content: 'abc' }));
    // draft === content → unchanged
    let ret: Awaited<ReturnType<typeof result.current.saveFile>> | undefined;
    await act(async () => {
      ret = await result.current.saveFile();
    });
    expect(saveProjectFile).not.toHaveBeenCalled();
    expect(ret).toBe('noop');
  });

  it('surfaces a save failure with the real error message', async () => {
    (saveProjectFile as Fn).mockRejectedValueOnce(new Error('disk full'));
    const { result } = await setup(true);
    await open(result, 'a.ts', file({ content: 'abc' }));
    await act(async () => {
      result.current.updateDraft('abcX');
      await flush();
    });
    let ret: Awaited<ReturnType<typeof result.current.saveFile>> | undefined;
    await act(async () => {
      ret = await result.current.saveFile();
    });
    expect(ret).toEqual({ error: 'disk full' });
    expect(result.current.saveError).toBe('disk full');
  });
});

describe('useFileTree — discard-confirmation guard', () => {
  async function dirtyEditing(result: { current: ReturnType<typeof useFileTree> }) {
    await open(result, 'a.ts', file({ content: 'abc' }));
    await act(async () => {
      result.current.updateDraft('abcX');
      await flush();
    });
    expect(result.current.isDirty).toBe(true);
  }

  it('does NOT switch files while dirty — it stages a pending confirmation', async () => {
    const { result } = await setup(true);
    await dirtyEditing(result);

    (readProjectFile as Fn).mockClear();
    await act(async () => {
      result.current.selectFile('b.ts');
      await flush();
    });

    expect(result.current.pendingAction).toEqual({ kind: 'switch', path: 'b.ts' });
    expect(result.current.selectedFilePath).toBe('a.ts'); // unchanged
    expect(readProjectFile).not.toHaveBeenCalled(); // b.ts never loaded
  });

  it('confirming the pending switch discards the buffer and loads the new file', async () => {
    const { result } = await setup(true);
    await dirtyEditing(result);
    await act(async () => {
      result.current.selectFile('b.ts');
      await flush();
    });

    (readProjectFile as Fn).mockResolvedValue(file({ content: 'bbb' }));
    await act(async () => {
      result.current.confirmPendingAction();
      await flush();
    });

    expect(result.current.selectedFilePath).toBe('b.ts');
    expect(result.current.draft).toBe('bbb');
    expect(result.current.pendingAction).toBeNull();
  });

  it('cancelling the pending switch keeps the file and the unsaved edits', async () => {
    const { result } = await setup(true);
    await dirtyEditing(result);
    await act(async () => {
      result.current.selectFile('b.ts');
      await flush();
    });

    act(() => result.current.cancelPendingAction());

    expect(result.current.pendingAction).toBeNull();
    expect(result.current.selectedFilePath).toBe('a.ts');
    expect(result.current.draft).toBe('abcX'); // edits intact
  });

  it('turning edit mode OFF while dirty stages a confirmation instead of dropping edits', async () => {
    const { result } = await setup(true);
    await dirtyEditing(result);

    await act(async () => {
      result.current.setEditMode(false);
      await flush();
    });

    // Not yet applied — still editing, still dirty, still persisted on.
    expect(result.current.pendingAction).toEqual({ kind: 'disable-edit' });
    expect(result.current.editModeEnabled).toBe(true);
    expect(result.current.isDirty).toBe(true);

    await act(async () => {
      result.current.confirmPendingAction();
      await flush();
    });
    expect(result.current.editModeEnabled).toBe(false);
    expect(localStorage.getItem(EDIT_KEY)).toBe('0');
    expect(result.current.isEditing).toBe(false);
  });

  it('switching to a non-dirty file goes straight through (no confirmation)', async () => {
    const { result } = await setup(true);
    await open(result, 'a.ts', file({ content: 'abc' }));
    // not dirty — switch should just load
    await open(result, 'b.ts', file({ content: 'bbb' }));
    expect(result.current.pendingAction).toBeNull();
    expect(result.current.selectedFilePath).toBe('b.ts');
    expect(result.current.draft).toBe('bbb');
  });
});

describe('useFileTree — read-failure log level', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  /** Select a file whose read rejects with a plain CommandError (the IPC shape). */
  async function openFailing(message: string) {
    (readProjectFile as Fn).mockRejectedValue({ type: 'Other', message });
    const { result } = await setup();
    await act(async () => {
      result.current.selectFile('a.ts');
      await flush();
    });
  }

  it('warns (not errors) when the file vanished under a stale tab (#834)', async () => {
    await openFailing('File not found: a.ts');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.warn as Fn).toHaveBeenCalledWith('Failed to read file', {
      path: 'a.ts',
      error: 'File not found: a.ts',
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.error as Fn).not.toHaveBeenCalled();
  });

  it('warns when the OS denies access to the file (#837)', async () => {
    await openFailing("Can't read a.ts — permission denied. It may be locked by another program.");
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.warn as Fn).toHaveBeenCalled();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.error as Fn).not.toHaveBeenCalled();
  });

  const FOLDER_GONE =
    "The folder '<project>' no longer exists — it may have been moved, renamed, or deleted outside Ship Studio";

  it('warns when the whole project folder is gone (#1022)', async () => {
    await openFailing(FOLDER_GONE);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.warn as Fn).toHaveBeenCalledWith('Failed to read file', {
      path: 'a.ts',
      error: FOLDER_GONE,
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.error as Fn).not.toHaveBeenCalled();
  });

  it('warns when the file tree finds the project folder gone (#1021)', async () => {
    (listProjectFiles as Fn).mockRejectedValueOnce({
      type: 'Other',
      message: FOLDER_GONE,
      expected: true,
    });
    await setup();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.warn as Fn).toHaveBeenCalledWith('Failed to load file tree', {
      error: FOLDER_GONE,
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.error as Fn).not.toHaveBeenCalled();
  });

  it('still errors on a genuine read failure', async () => {
    await openFailing("Failed to resolve file 'a.ts': something unexpected");
    // eslint-disable-next-line @typescript-eslint/unbound-method -- inspecting the logger mock's calls, not invoking it bound
    expect(logger.error as Fn).toHaveBeenCalled();
  });
});
