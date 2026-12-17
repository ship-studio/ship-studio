import type { FolderInfo } from '../../lib/folders';

export interface FolderOption {
  folder: FolderInfo;
  depth: number;
}

/** Return the known path from the dashboard root to a folder. */
export function getFolderPath(folders: FolderInfo[], folderId: string | null): FolderInfo[] {
  if (!folderId) return [];

  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const path: FolderInfo[] = [];
  const visited = new Set<string>();
  let folder = foldersById.get(folderId);

  while (folder && !visited.has(folder.id)) {
    visited.add(folder.id);
    path.unshift(folder);
    folder = folder.parent_id ? foldersById.get(folder.parent_id) : undefined;
  }

  return path;
}

/** Flatten all folders in tree order for destination pickers. */
export function flattenFolders(folders: FolderInfo[]): FolderOption[] {
  const childrenByParent = new Map<string | null, FolderInfo[]>();
  for (const folder of folders) {
    const parentId = folder.parent_id ?? null;
    const children = childrenByParent.get(parentId) ?? [];
    children.push(folder);
    childrenByParent.set(parentId, children);
  }

  const result: FolderOption[] = [];
  const visited = new Set<string>();
  const visit = (parentId: string | null, depth: number) => {
    for (const folder of childrenByParent.get(parentId) ?? []) {
      if (visited.has(folder.id)) continue;
      visited.add(folder.id);
      result.push({ folder, depth });
      visit(folder.id, depth + 1);
    }
  };

  visit(null, 0);
  for (const folder of folders) {
    if (visited.has(folder.id)) continue;
    visited.add(folder.id);
    result.push({ folder, depth: 0 });
    visit(folder.id, 1);
  }

  return result;
}
