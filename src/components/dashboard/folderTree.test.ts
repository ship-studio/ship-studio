import { describe, expect, it } from 'vitest';
import type { FolderInfo } from '../../lib/folders';
import { flattenFolders, getFolderPath } from './folderTree';

const folder = (id: string, parent_id: string | null = null): FolderInfo => ({
  id,
  parent_id,
  name: id,
  project_count: 0,
  preview_thumbnails: [],
  updated_at: 0,
});

describe('dashboard folder tree', () => {
  it('builds a root-to-folder path through its ancestors', () => {
    const folders = [folder('root'), folder('child', 'root'), folder('grandchild', 'child')];

    expect(getFolderPath(folders, 'grandchild').map(({ id }) => id)).toEqual([
      'root',
      'child',
      'grandchild',
    ]);
    expect(getFolderPath(folders, null)).toEqual([]);
  });

  it('flattens folders in tree order and retains orphaned entries', () => {
    const folders = [folder('child', 'root'), folder('root'), folder('orphan', 'missing')];

    expect(flattenFolders(folders).map(({ folder: item, depth }) => [item.id, depth])).toEqual([
      ['root', 0],
      ['child', 1],
      ['orphan', 0],
    ]);
  });

  it('stops at malformed cycles rather than looping', () => {
    const folders = [folder('a', 'b'), folder('b', 'a')];

    expect(getFolderPath(folders, 'a').map(({ id }) => id)).toEqual(['b', 'a']);
    expect(flattenFolders(folders)).toHaveLength(2);
  });
});
