import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectOrder } from './useProjectOrder';

describe('useProjectOrder', () => {
  beforeEach(() => localStorage.clear());

  it('reacts to repeated drags and restores the chosen order after remount', () => {
    const first = renderHook(() => useProjectOrder('workspace-a', null));

    act(() => first.result.current.reorderProjects(['/p/b', '/p/a']));
    expect(first.result.current.manualOrder).toEqual(['/p/b', '/p/a']);
    act(() => first.result.current.reorderProjects(['folder:folder-2', '/p/a', 'folder:folder-1']));
    expect(first.result.current.sortBy).toBe('manual');
    expect(first.result.current.manualOrder).toEqual([
      'folder:folder-2',
      '/p/a',
      'folder:folder-1',
    ]);

    first.unmount();
    const restored = renderHook(() => useProjectOrder('workspace-a', null));
    expect(restored.result.current.sortBy).toBe('manual');
    expect(restored.result.current.manualOrder).toEqual([
      'folder:folder-2',
      '/p/a',
      'folder:folder-1',
    ]);
  });

  it('persists explicit sorting per workspace and folder', () => {
    const hook = renderHook(({ workspace, folder }) => useProjectOrder(workspace, folder), {
      initialProps: { workspace: 'workspace-a', folder: null as string | null },
    });
    act(() => hook.result.current.setSortBy('name'));
    expect(hook.result.current.sortBy).toBe('name');

    hook.unmount();
    const restored = renderHook(({ workspace, folder }) => useProjectOrder(workspace, folder), {
      initialProps: { workspace: 'workspace-a', folder: null as string | null },
    });
    expect(restored.result.current.sortBy).toBe('name');

    restored.rerender({ workspace: 'workspace-a', folder: 'folder-1' });
    expect(restored.result.current.sortBy).toBe('last_opened');
    restored.rerender({ workspace: 'workspace-b', folder: 'folder-1' });
    expect(restored.result.current.sortBy).toBe('last_opened');
    restored.rerender({ workspace: 'workspace-a', folder: null });
    expect(restored.result.current.sortBy).toBe('name');
  });

  it('keeps reordering responsive when browser storage writes fail', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    const hook = renderHook(() => useProjectOrder('workspace-a', null));

    act(() => hook.result.current.reorderProjects(['/p/b', '/p/a']));

    expect(hook.result.current.sortBy).toBe('manual');
    expect(hook.result.current.manualOrder).toEqual(['/p/b', '/p/a']);
  });
});
