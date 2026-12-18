import { useCallback } from 'react';
import { trackEvent } from '../../lib/analytics';
import { createFolder, renameFolder, type FolderDetails, type FolderInfo } from '../../lib/folders';

/** Owns folder create/edit persistence and list refresh. */
export function useDashboardFolderDetails(
  currentFolderId: string | null,
  loadFolders: () => Promise<void>
) {
  const handleCreateFolder = useCallback(
    async (name: string, details: FolderDetails) => {
      await createFolder(name, currentFolderId, details);
      void trackEvent('folder_created', { $screen_name: 'Dashboard' });
      await loadFolders();
    },
    [currentFolderId, loadFolders]
  );

  const handleRenameFolder = useCallback(
    async (folder: FolderInfo, name: string, details: FolderDetails) => {
      await renameFolder(folder.id, name, details);
      await loadFolders();
    },
    [loadFolders]
  );

  return { handleCreateFolder, handleRenameFolder };
}
