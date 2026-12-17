import type { DashboardProject } from '../../lib/project';
import type { FolderInfo } from '../../lib/folders';
import { folderGridItemKey } from '../../lib/project-grid-drag';

export interface ProjectGridProject extends DashboardProject {
  thumbnailData: string | null;
}

export type ProjectGridItem =
  | { key: string; kind: 'folder'; folder: FolderInfo }
  | { key: string; kind: 'project'; project: ProjectGridProject };

/** Put the open folder in the first grid slot ahead of its contents. */
export function prependFolderAnchor(
  contents: ProjectGridItem[],
  folder: FolderInfo
): ProjectGridItem[] {
  const anchor: ProjectGridItem = {
    key: folderGridItemKey(folder.id),
    kind: 'folder',
    folder,
  };
  return [anchor, ...contents];
}
