import { describe, expect, it } from 'vitest';
import type { FolderInfo } from '../../lib/folders';
import { folderGridItemKey } from '../../lib/project-grid-drag';
import { prependFolderAnchor, type ProjectGridItem } from './projectGridNavigation';

function folder(id: string): FolderInfo {
  return {
    id,
    name: id,
    parent_id: null,
    project_count: 0,
    preview_thumbnails: [],
    updated_at: 0,
  };
}

function item(id: string): ProjectGridItem {
  return { key: folderGridItemKey(id), kind: 'folder', folder: folder(id) };
}

describe('prependFolderAnchor', () => {
  it('puts the retained folder in the first slot at every depth', () => {
    const contents = [item('one'), item('two'), item('three'), item('four')];
    const result = prependFolderAnchor(contents, folder('anchor'));

    expect(result.map((item) => item.key)).toEqual([
      folderGridItemKey('anchor'),
      folderGridItemKey('one'),
      folderGridItemKey('two'),
      folderGridItemKey('three'),
      folderGridItemKey('four'),
    ]);
  });

  it('puts an empty folder in the first slot by itself', () => {
    const result = prependFolderAnchor([], folder('anchor'));

    expect(result.map((item) => item.key)).toEqual([folderGridItemKey('anchor')]);
  });
});
