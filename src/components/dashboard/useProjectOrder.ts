import { useCallback, useState } from 'react';
import type { SortOption } from './SearchAndSort';
import {
  readManualProjectOrder,
  readProjectSort,
  saveManualProjectOrder,
  saveProjectSort,
} from './projectOrder';

interface ScopeOrder {
  sortBy: SortOption;
  order: string[];
}

function scopeKey(workspaceId: string, folderId: string | null): string {
  return `${encodeURIComponent(workspaceId)}:${encodeURIComponent(folderId ?? 'root')}`;
}

function readScope(workspaceId: string, folderId: string | null): ScopeOrder {
  return {
    sortBy: readProjectSort(workspaceId, folderId),
    order: readManualProjectOrder(workspaceId, folderId),
  };
}

/** Keeps each dashboard scope's sort mode and manual order reactive and persisted. */
export function useProjectOrder(workspaceId: string, folderId: string | null) {
  const key = scopeKey(workspaceId, folderId);
  const [scopes, setScopes] = useState<Record<string, ScopeOrder>>(() => ({
    [key]: readScope(workspaceId, folderId),
  }));
  const current = scopes[key] ?? readScope(workspaceId, folderId);

  const setSortBy = useCallback(
    (sortBy: SortOption) => {
      saveProjectSort(workspaceId, folderId, sortBy);
      setScopes((previous) => {
        const scope = previous[key] ?? readScope(workspaceId, folderId);
        return { ...previous, [key]: { ...scope, sortBy } };
      });
    },
    [folderId, key, workspaceId]
  );

  const reorderProjects = useCallback(
    (orderedKeys: string[]) => {
      saveManualProjectOrder(workspaceId, folderId, orderedKeys);
      saveProjectSort(workspaceId, folderId, 'manual');
      setScopes((previous) => ({
        ...previous,
        [key]: { sortBy: 'manual', order: [...orderedKeys] },
      }));
    },
    [folderId, key, workspaceId]
  );

  return { sortBy: current.sortBy, manualOrder: current.order, setSortBy, reorderProjects };
}
