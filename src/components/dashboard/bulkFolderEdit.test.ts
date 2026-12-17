import { describe, expect, it, vi } from 'vitest';
import type { FolderDetails, FolderInfo } from '../../lib/folders';
import {
  describeBulkFolderEditResult,
  refreshFolders,
  updateFoldersSequentially,
} from './bulkFolderEdit';

const folder = (id: string): FolderInfo => ({
  id,
  name: `Folder ${id}`,
  parent_id: null,
  project_count: 0,
  preview_thumbnails: [],
  updated_at: 1,
});

describe('updateFoldersSequentially', () => {
  it('keeps folder names and updates each selected folder in sequence', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const updateFolder = vi.fn((id: string, name?: string, details?: FolderDetails) => {
      order.push(id);
      expect(name).toBeUndefined();
      expect(details).toEqual({ color: 'teal' });
      if (id === 'one') {
        return new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve();
    });

    const resultPromise = updateFoldersSequentially(
      [folder('one'), folder('two')],
      { color: 'teal' },
      updateFolder
    );

    expect(order).toEqual(['one']);
    releaseFirst();
    const result = await resultPromise;
    expect(order).toEqual(['one', 'two']);
    expect(result).toEqual({ updatedCount: 2 });
  });

  it('stops at the first failure and reports the completed prefix', async () => {
    const updateFolder = vi
      .fn<(id: string, name?: string, details?: FolderDetails) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('folder is locked'));

    const result = await updateFoldersSequentially(
      [folder('one'), folder('two'), folder('three')],
      { description: null },
      updateFolder
    );

    expect(updateFolder).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      updatedCount: 1,
      failedFolderName: 'Folder two',
      errorMessage: 'folder is locked',
    });
    expect(describeBulkFolderEditResult(result, 3)).toBe(
      'Updated 1 of 3 folders. Couldn’t update “Folder two”: folder is locked'
    );
  });
});

describe('refreshFolders', () => {
  it('runs the dashboard refresh and verifies that the folder read succeeded', async () => {
    const order: string[] = [];

    await refreshFolders(
      () => {
        order.push('refresh');
        return Promise.resolve();
      },
      () => {
        order.push('verify');
        return Promise.resolve([]);
      }
    );

    expect(order).toEqual(['refresh', 'verify']);
  });

  it('propagates a failed verification so a caller can retry only the refresh', async () => {
    const error = new Error('folder read failed');
    const refresh = vi.fn(() => Promise.resolve());

    await expect(refreshFolders(refresh, () => Promise.reject(error))).rejects.toBe(error);
    expect(refresh).toHaveBeenCalledOnce();
  });
});
