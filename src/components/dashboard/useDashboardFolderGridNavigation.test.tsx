import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useDashboardFolderGridNavigation } from './useDashboardFolderGridNavigation';

describe('useDashboardFolderGridNavigation', () => {
  it('does not complete a deferred Back after breadcrumb navigation changes folders', async () => {
    const grid = document.createElement('div');
    grid.style.setProperty('--duration-standard', '200ms');
    const anchor = document.createElement('div');
    anchor.dataset.projectGridFolderId = 'folder-c';
    anchor.dataset.projectGridKey = 'folder:folder-c';
    anchor.dataset.projectGridItem = 'true';
    const child = document.createElement('div');
    child.dataset.projectGridKey = '/project/one';
    child.dataset.projectGridItem = 'true';
    grid.append(anchor, child);
    const rect = { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 };
    vi.spyOn(grid, 'getBoundingClientRect').mockReturnValue(rect as DOMRect);
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(rect as DOMRect);
    vi.spyOn(child, 'getBoundingClientRect').mockReturnValue(rect as DOMRect);

    let finishAnimation!: () => void;
    Object.defineProperty(child, 'animate', {
      value: vi.fn(() => ({
        finished: new Promise<void>((resolve) => {
          finishAnimation = resolve;
        }),
        cancel: vi.fn(),
      })),
    });

    const onNavigateUp = vi.fn();
    const options = {
      viewMode: 'list' as const,
      currentFolderId: 'folder-c',
      folderContentsLoading: false,
      items: [],
      gridRef: { current: grid },
      onOpenFolder: vi.fn(),
      onNavigateUp,
      onNavigateRoot: vi.fn(),
    };
    const { result, rerender } = renderHook(
      ({ currentFolderId }) => useDashboardFolderGridNavigation({ ...options, currentFolderId }),
      { initialProps: { currentFolderId: 'folder-c' } }
    );

    let navigation!: Promise<void>;
    act(() => {
      navigation = result.current.navigateUp();
    });
    rerender({ currentFolderId: 'folder-b' });
    await act(async () => {
      finishAnimation();
      await navigation;
    });

    expect(onNavigateUp).not.toHaveBeenCalled();
  });
});
