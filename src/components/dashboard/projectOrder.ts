/** Storage helpers for mixed dashboard folder/project order, scoped to a workspace and folder. */

const STORAGE_PREFIX = 'ship-studio-project-order-v1';
const SORT_STORAGE_PREFIX = 'ship-studio-project-sort-v1';

function storageKey(workspaceId: string, folderId: string | null): string {
  return `${STORAGE_PREFIX}:${encodeURIComponent(workspaceId)}:${encodeURIComponent(folderId ?? 'root')}`;
}

function sortStorageKey(workspaceId: string, folderId: string | null): string {
  return `${SORT_STORAGE_PREFIX}:${encodeURIComponent(workspaceId)}:${encodeURIComponent(folderId ?? 'root')}`;
}

export function readProjectSort(
  workspaceId: string,
  folderId: string | null,
  storage: Pick<Storage, 'getItem'> = localStorage
): 'last_opened' | 'name' | 'manual' {
  try {
    const value = storage.getItem(sortStorageKey(workspaceId, folderId));
    return value === 'name' || value === 'manual' ? value : 'last_opened';
  } catch {
    return 'last_opened';
  }
}

export function saveProjectSort(
  workspaceId: string,
  folderId: string | null,
  sort: 'last_opened' | 'name' | 'manual',
  storage: Pick<Storage, 'setItem'> = localStorage
): void {
  try {
    storage.setItem(sortStorageKey(workspaceId, folderId), sort);
  } catch {
    // Sorting remains available when browser storage is unavailable.
  }
}

export function readManualProjectOrder(
  workspaceId: string,
  folderId: string | null,
  storage: Pick<Storage, 'getItem'> = localStorage
): string[] {
  try {
    const value: unknown = JSON.parse(storage.getItem(storageKey(workspaceId, folderId)) ?? 'null');
    return Array.isArray(value)
      ? [...new Set(value.filter((key): key is string => typeof key === 'string'))]
      : [];
  } catch {
    return [];
  }
}

export function saveManualProjectOrder(
  workspaceId: string,
  folderId: string | null,
  orderedKeys: string[],
  storage: Pick<Storage, 'setItem'> = localStorage
): void {
  try {
    storage.setItem(storageKey(workspaceId, folderId), JSON.stringify([...new Set(orderedKeys)]));
  } catch {
    // Keep drag sorting usable when browser storage is unavailable.
  }
}

/** Keep saved items in their order, remove missing projects, then append new ones. */
export function applyManualProjectOrder<T extends { path: string }>(
  projects: T[],
  savedPaths: string[]
): T[] {
  const byPath = new Map(projects.map((project) => [project.path, project]));
  const ordered = savedPaths.flatMap((path) => {
    const project = byPath.get(path);
    if (!project) return [];
    byPath.delete(path);
    return [project];
  });
  return [...ordered, ...byPath.values()];
}
