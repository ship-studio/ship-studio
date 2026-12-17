import { useCallback } from 'react';
import { moveProjectToFolder } from '../../lib/folders';
import { asCommandError, formatCommandError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { trackEvent } from '../../lib/analytics';

interface Options {
  loadProjects: () => Promise<boolean>;
  refreshFolders: () => Promise<boolean>;
  refreshCurrentFolderMembership: () => void;
  showToast: (
    message: string,
    type?: 'success' | 'error' | 'info',
    action?: {
      label: string;
      onClick: () => void;
    }
  ) => void;
}

/** Performs project folder moves and keeps the dashboard refresh separate from the move. */
export function useDashboardProjectMoves({
  loadProjects,
  refreshFolders,
  refreshCurrentFolderMembership,
  showToast,
}: Options) {
  const refreshAfterMove = useCallback(async () => {
    const [projectsLoaded, foldersLoaded] = await Promise.all([loadProjects(), refreshFolders()]);
    refreshCurrentFolderMembership();
    return projectsLoaded && foldersLoaded;
  }, [loadProjects, refreshCurrentFolderMembership, refreshFolders]);

  const showRefreshError = useCallback(() => {
    const retry = () => {
      void refreshAfterMove().then((loaded) => {
        if (!loaded) {
          showToast('The project moved, but the dashboard could not refresh.', 'error', {
            label: 'Retry refresh',
            onClick: retry,
          });
        }
      });
    };
    showToast('The project moved, but the dashboard could not refresh.', 'error', {
      label: 'Retry refresh',
      onClick: retry,
    });
  }, [refreshAfterMove, showToast]);

  const moveProject = useCallback(
    async (projectPath: string, folderId: string | null) => {
      await moveProjectToFolder(projectPath, folderId);
      void trackEvent('project_moved_to_folder', { $screen_name: 'Dashboard' });
      if (!(await refreshAfterMove())) showRefreshError();
    },
    [refreshAfterMove, showRefreshError]
  );

  const dropProject = useCallback(
    async (projectPath: string, folderId: string | null) => {
      try {
        await moveProjectToFolder(projectPath, folderId);
        void trackEvent('project_moved_to_folder', { $screen_name: 'Dashboard' });
      } catch (error) {
        const message = formatCommandError(asCommandError(error));
        logger.error('Failed to move project to folder', { projectPath, folderId, error: message });
        showToast(`Couldn’t move project to folder: ${message}`, 'error');
        throw error;
      }
      if (!(await refreshAfterMove())) showRefreshError();
    },
    [refreshAfterMove, showRefreshError, showToast]
  );

  return { moveProject, dropProject };
}
