import { asCommandError, formatCommandError } from '../../lib/errors';
import { renameFolder, type FolderDetails, type FolderInfo } from '../../lib/folders';

export interface BulkFolderEditResult {
  updatedCount: number;
  failedFolderName?: string;
  errorMessage?: string;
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
      await updateFolder(folder.id, folder.name, details);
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

/** Describe a complete or partial folder edit in UI-friendly language. */
export function describeBulkFolderEditResult(
  result: BulkFolderEditResult,
  totalCount: number
): string {
  if (!result.errorMessage || !result.failedFolderName) {
    return `Updated ${result.updatedCount} ${result.updatedCount === 1 ? 'folder' : 'folders'}.`;
  }

  const progress = result.updatedCount
    ? `Updated ${result.updatedCount} of ${totalCount} folders. `
    : '';
  return `${progress}Couldn’t update “${result.failedFolderName}”: ${result.errorMessage}`;
}
