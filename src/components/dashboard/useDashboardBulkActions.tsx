import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EditIcon, TrashIcon, CloseIcon } from '@/components/icons';
import { useCommands } from '../../commands/useCommands';
import { asCommandError, formatCommandError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import type { FolderDetails, FolderInfo } from '../../lib/folders';
import type { DashboardProject } from '../../lib/project';
import { useProjectBulkActions } from '../../hooks/useProjectBulkActions';
import type { ProjectViewMode } from './ProjectGridView';
import {
  describeBulkFolderEditResult,
  refreshFolders,
  updateFoldersSequentially,
} from './bulkFolderEdit';

interface UseDashboardBulkActionsOptions<T extends DashboardProject> {
  filteredProjects: T[];
  filteredFolders: FolderInfo[];
  pinnedSet?: ReadonlySet<string>;
  onTogglePin?: (projectPath: string, pinned: boolean) => void | Promise<void>;
  loadAll: () => Promise<void>;
  refreshFolders: () => Promise<boolean>;
  showToast: (message: string, type?: 'success' | 'error' | 'info') => void;
  viewMode: ProjectViewMode;
}

interface PendingFolderRefresh {
  updatedCount: number;
  targetIds: string[];
  details: FolderDetails;
}

function sameDetails(left: FolderDetails, right: FolderDetails): boolean {
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([key, value]) => right[key as keyof FolderDetails] === value)
  );
}

/** Owns mixed project/folder selection and the list's bulk actions. */
export function useDashboardBulkActions<T extends DashboardProject>({
  filteredProjects,
  filteredFolders,
  pinnedSet,
  onTogglePin,
  loadAll,
  refreshFolders: refreshDashboardFolders,
  showToast,
  viewMode,
}: UseDashboardBulkActionsOptions<T>) {
  const projectActions = useProjectBulkActions({
    filteredProjects,
    pinnedSet,
    onTogglePin,
    loadAll,
    showToast,
  });
  const selectVisibleProjects = projectActions.handleSelectAllVisible;
  const clearProjectSelection = projectActions.handleClearProjectSelection;
  const [selectedFolderIds, setSelectedFolderIds] = useState<Set<string>>(() => new Set());
  const [folderEditTargets, setFolderEditTargets] = useState<FolderInfo[] | null>(null);
  const folderRefreshPending = useRef<PendingFolderRefresh | null>(null);
  const visibleFolderIds = useMemo(
    () => new Set(filteredFolders.map((folder) => folder.id)),
    [filteredFolders]
  );
  const visibleSelectedFolderIds = useMemo(
    () => new Set([...selectedFolderIds].filter((id) => visibleFolderIds.has(id))),
    [selectedFolderIds, visibleFolderIds]
  );

  useEffect(() => {
    const shouldClear = viewMode !== 'list';
    const hasHiddenSelection = [...selectedFolderIds].some((id) => !visibleFolderIds.has(id));
    if (!shouldClear && !hasHiddenSelection) return;

    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setSelectedFolderIds((previous) => {
        const next = shouldClear
          ? new Set<string>()
          : new Set([...previous].filter((id) => visibleFolderIds.has(id)));
        return next.size === previous.size && [...next].every((id) => previous.has(id))
          ? previous
          : next;
      });
    });

    return () => {
      cancelled = true;
    };
  }, [selectedFolderIds, viewMode, visibleFolderIds]);

  const selectedProjectCount = projectActions.selectedCount;
  const selectedFolderCount = visibleSelectedFolderIds.size;
  const selectedCount = selectedProjectCount + selectedFolderCount;
  const selectableCount = filteredProjects.length + filteredFolders.length;
  const allVisibleSelected =
    selectableCount > 0 &&
    filteredProjects.every((project) => projectActions.selectedProjectPaths.has(project.path)) &&
    filteredFolders.every((folder) => visibleSelectedFolderIds.has(folder.id));
  const someVisibleSelected =
    filteredProjects.some((project) => projectActions.selectedProjectPaths.has(project.path)) ||
    filteredFolders.some((folder) => visibleSelectedFolderIds.has(folder.id));

  const handleToggleFolderSelection = useCallback((folderId: string) => {
    setSelectedFolderIds((previous) => {
      const next = new Set(previous);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }, []);

  const handleSelectAllVisible = useCallback(
    (selected: boolean) => {
      selectVisibleProjects(selected);
      setSelectedFolderIds((previous) => {
        const next = new Set(previous);
        for (const folder of filteredFolders) {
          if (selected) next.add(folder.id);
          else next.delete(folder.id);
        }
        return next;
      });
    },
    [filteredFolders, selectVisibleProjects]
  );

  const handleClearSelection = useCallback(() => {
    clearProjectSelection();
    setSelectedFolderIds(new Set());
  }, [clearProjectSelection]);

  const beginFolderEdit = useCallback(() => {
    const selectedFolders = filteredFolders.filter((folder) =>
      visibleSelectedFolderIds.has(folder.id)
    );
    if (selectedFolders.length > 0) setFolderEditTargets(selectedFolders);
  }, [filteredFolders, visibleSelectedFolderIds]);

  const closeFolderEdit = useCallback(() => {
    folderRefreshPending.current = null;
    setFolderEditTargets(null);
  }, []);

  const saveFolderEdit = useCallback(
    async (details: FolderDetails) => {
      const targets = folderEditTargets ?? [];
      const pending = folderRefreshPending.current;
      const matchingPending =
        pending &&
        pending.targetIds.length === targets.length &&
        pending.targetIds.every((id, index) => targets[index]?.id === id) &&
        sameDetails(pending.details, details);
      const result = matchingPending
        ? { updatedCount: pending.updatedCount }
        : await updateFoldersSequentially(targets, details);
      try {
        const refreshed = await refreshFolders(refreshDashboardFolders);
        if (!refreshed) throw new Error('Could not refresh dashboard folders.');
        folderRefreshPending.current = null;
      } catch (error) {
        folderRefreshPending.current = result.errorMessage
          ? null
          : { updatedCount: result.updatedCount, targetIds: targets.map(({ id }) => id), details };
        const refreshErrorMessage = formatCommandError(asCommandError(error));
        const failedResult = {
          ...result,
          errorMessage: result.errorMessage ?? refreshErrorMessage,
          refreshErrorMessage,
        };
        showToast(describeBulkFolderEditResult(failedResult, targets.length), 'error');
        return failedResult;
      }

      const message = describeBulkFolderEditResult(result, targets.length);
      if (result.errorMessage) {
        logger.error('Failed to bulk edit dashboard folders', {
          updatedCount: result.updatedCount,
          totalCount: targets.length,
          failedFolderName: result.failedFolderName,
          error: result.errorMessage,
        });
        showToast(message, 'error');
      } else {
        showToast(message, 'success');
      }
      return result;
    },
    [folderEditTargets, refreshDashboardFolders, showToast]
  );

  useCommands(
    () => [
      ...(selectedCount > 0
        ? [
            {
              id: 'dashboard.selection.clear',
              title: 'Clear dashboard selection',
              icon: <CloseIcon size={14} />,
              category: 'action' as const,
              when: 'home' as const,
              keywords: ['projects', 'folders', 'select'],
              run: handleClearSelection,
            },
          ]
        : []),
      ...(selectedFolderCount > 0
        ? [
            {
              id: 'dashboard.selection.editFolders',
              title: `Edit ${selectedFolderCount} selected ${selectedFolderCount === 1 ? 'folder' : 'folders'}`,
              icon: <EditIcon size={14} />,
              category: 'action' as const,
              when: 'home' as const,
              keywords: ['bulk', 'description', 'icon', 'colour', 'color'],
              run: beginFolderEdit,
            },
          ]
        : []),
      ...(selectedProjectCount > 0
        ? [
            {
              id: 'dashboard.selection.removeProjects',
              title: `Remove ${selectedProjectCount} selected ${selectedProjectCount === 1 ? 'project' : 'projects'} from Ship Studio`,
              icon: <CloseIcon size={14} />,
              category: 'action' as const,
              when: 'home' as const,
              keywords: ['bulk', 'hide', 'unregister'],
              run: () => projectActions.handleBeginBulkProjectAction('remove'),
            },
            ...(!projectActions.selectedIncludesExternalProject
              ? [
                  {
                    id: 'dashboard.selection.deleteProjects',
                    title: `Delete ${selectedProjectCount} selected project ${selectedProjectCount === 1 ? 'folder' : 'folders'} from this computer`,
                    icon: <TrashIcon size={14} />,
                    category: 'action' as const,
                    when: 'home' as const,
                    keywords: ['bulk', 'files', 'permanent'],
                    run: () => projectActions.handleBeginBulkProjectAction('delete'),
                  },
                ]
              : []),
          ]
        : []),
    ],
    [
      beginFolderEdit,
      handleClearSelection,
      projectActions.handleBeginBulkProjectAction,
      projectActions.selectedIncludesExternalProject,
      selectedCount,
      selectedFolderCount,
      selectedProjectCount,
    ]
  );

  return {
    ...projectActions,
    selectedFolderIds: visibleSelectedFolderIds,
    selectedFolderCount,
    selectedProjectCount,
    selectedCount,
    allVisibleSelected,
    someVisibleSelected,
    handleSelectAllVisible,
    handleToggleFolderSelection,
    handleClearSelection,
    folderEditTargets,
    closeFolderEdit,
    beginFolderEdit,
    saveFolderEdit,
  };
}
