import { useCallback } from 'react';
import { moveFolder } from '../../lib/folders';
import { asCommandError, formatCommandError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { trackEvent } from '../../lib/analytics';
import { useOptionalToast } from '../../contexts/ToastContext';

interface Options {
  loadFolders: () => Promise<void>;
  refreshCurrentFolderMembership: () => void;
}

/** Moves a folder, refreshes the visible hierarchy, and reports failures. */
export function useMoveDashboardFolder({ loadFolders, refreshCurrentFolderMembership }: Options) {
  const { showToast } = useOptionalToast();

  return useCallback(
    async (folderId: string, parentId: string | null) => {
      try {
        await moveFolder(folderId, parentId);
        void trackEvent('folder_moved', { $screen_name: 'Dashboard' });
        await loadFolders();
        refreshCurrentFolderMembership();
      } catch (error) {
        const message = formatCommandError(asCommandError(error));
        logger.error('Failed to move folder', { folderId, parentId, error: message });
        showToast(`Couldn’t move folder: ${message}`, 'error');
        throw error;
      }
    },
    [loadFolders, refreshCurrentFolderMembership, showToast]
  );
}
