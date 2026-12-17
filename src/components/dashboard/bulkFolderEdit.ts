import { asCommandError, formatCommandError } from '../../lib/errors';
import { renameFolder, type FolderDetails, type FolderInfo } from '../../lib/folders';

export interface BulkFolderEditResult {
  updatedCount: number;
  failedFolderName?: string;
  errorMessage?: string;
  refreshErrorMessage?: string;
}

/** Apply one partial metadata update in order, retaining the first failure. */
export async function updateFoldersSequentially(
  folders: FolderInfo[],
  details: FolderDetails,
  updateFolder: typeof renameFolder = renameFolder
): Promise<BulkFolderEditResult> {
  let updatedCount = 0;

  for (const folder of folders) {
    try {
      await updateFolder(folder.id, undefined, details);
      updatedCount += 1;
    } catch (error) {
      return {
        updatedCount,
        failedFolderName: folder.name,
        errorMessage: formatCommandError(asCommandError(error)),
      };
    }
  }

  return { updatedCount };
}

/** Refresh the dashboard through its bounded loader and return whether it succeeded. */
export async function refreshFolders(refresh: () => Promise<boolean>): Promise<boolean> {
  return refresh();
}

/** Describe a complete or partial folder edit in UI-friendly language. */
export function describeBulkFolderEditResult(
  result: BulkFolderEditResult,
  totalCount: number
): string {
  if (result.refreshErrorMessage) {
    const updateFailure =
      result.failedFolderName && result.errorMessage
        ? `Updated ${result.updatedCount} of ${totalCount} folders. Couldn’t update “${result.failedFolderName}”: ${result.errorMessage}. `
        : 'Folder changes were saved, but ';
    return `${updateFailure}the dashboard couldn’t refresh. Retry to reload: ${result.refreshErrorMessage}`;
  }
  if (!result.errorMessage || !result.failedFolderName) {
    return `Updated ${result.updatedCount} ${result.updatedCount === 1 ? 'folder' : 'folders'}.`;
  }

  const progress = result.updatedCount
    ? `Updated ${result.updatedCount} of ${totalCount} folders. `
    : '';
  return `${progress}Couldn’t update “${result.failedFolderName}”: ${result.errorMessage}`;
}
