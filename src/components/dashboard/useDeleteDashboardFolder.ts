import { useCallback, useState } from 'react';
import { asCommandError, formatCommandError } from '../../lib/errors';
import { trackEvent } from '../../lib/analytics';
import { deleteFolder, type FolderInfo } from '../../lib/folders';
import { logger } from '../../lib/logger';

/** Owns the dashboard folder delete confirmation and refresh flow. */
export function useDeleteDashboardFolder(
  currentFolderId: string | null,
  setCurrentFolderId: (folderId: string | null) => void,
  loadAll: () => Promise<void>
) {
  const [deleteFolderConfirm, setDeleteFolderConfirm] = useState<FolderInfo | null>(null);
  const [deletingFolder, setDeletingFolder] = useState(false);

  const handleDeleteFolder = useCallback(
    async (folder: FolderInfo) => {
      setDeletingFolder(true);
      try {
        await deleteFolder(folder.id);
        if (folder.id === currentFolderId) setCurrentFolderId(folder.parent_id ?? null);
        void trackEvent('folder_deleted', { $screen_name: 'Dashboard' });
        setDeleteFolderConfirm(null);
        await loadAll();
      } catch (error) {
        logger.error('Failed to delete folder', {
          error: formatCommandError(asCommandError(error)),
        });
        alert('Failed to delete folder: ' + formatCommandError(asCommandError(error)));
      } finally {
        setDeletingFolder(false);
      }
    },
    [currentFolderId, loadAll, setCurrentFolderId]
  );

  return { deleteFolderConfirm, setDeleteFolderConfirm, deletingFolder, handleDeleteFolder };
}
