import { useCallback } from 'react';
import { moveFolder } from '../../lib/folders';
import { asCommandError, formatCommandError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { trackEvent } from '../../lib/analytics';
import { useOptionalToast } from '../../contexts/ToastContext';

interface Options {
  refreshFolders: () => Promise<boolean>;
  refreshCurrentFolderMembership: () => void;
}

/** Moves a folder, refreshes the visible hierarchy, and reports failures. */
export function useMoveDashboardFolder({
  refreshFolders,
  refreshCurrentFolderMembership,
}: Options) {
  const { showToast } = useOptionalToast();

  return useCallback(
    async (folderId: string, parentId: string | null) => {
      try {
        await moveFolder(folderId, parentId);
        void trackEvent('folder_moved', { $screen_name: 'Dashboard' });
        const refreshed = await refreshFolders();
        refreshCurrentFolderMembership();
        if (refreshed === false) {
          const retry = () =>
            void refreshFolders().then((loaded) => {
              if (loaded) refreshCurrentFolderMembership();
              else showRefreshError();
            });
          const showRefreshError = () =>
            showToast('The folder moved, but the dashboard could not refresh.', 'error', {
              label: 'Retry refresh',
              onClick: retry,
            });
          showRefreshError();
        }
      } catch (error) {
        const message = formatCommandError(asCommandError(error));
        logger.error('Failed to move folder', { folderId, parentId, error: message });
        showToast(`Couldn’t move folder: ${message}`, 'error');
        throw error;
      }
    },
    [refreshFolders, refreshCurrentFolderMembership, showToast]
  );
}
