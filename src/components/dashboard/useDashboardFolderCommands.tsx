import { useCommands } from '../../commands/useCommands';
import {
  createDashboardFolderCommands,
  type DashboardFolderCommandOptions,
} from './dashboardFolderCommands';

/** Adds the dashboard folder and ordering actions to Cmd+K. */
export function useDashboardFolderCommands(options: DashboardFolderCommandOptions): void {
  const {
    currentFolderId,
    parentFolderId,
    childFolders,
    projects,
    manualOrder,
    sortBy,
    regeneratingThumbnailProjectPath,
    onNavigateUp,
    onCreateFolder,
    onEditFolder,
    onDeleteFolder,
    onOpenFolder,
    onMoveFolder,
    onSetSortBy,
    onReorderProjects,
    onRegenerateThumbnail,
  } = options;
  useCommands(
    () =>
      createDashboardFolderCommands({
        currentFolderId,
        parentFolderId,
        childFolders,
        projects,
        manualOrder,
        sortBy,
        regeneratingThumbnailProjectPath,
        onNavigateUp,
        onCreateFolder,
        onEditFolder,
        onDeleteFolder,
        onOpenFolder,
        onMoveFolder,
        onSetSortBy,
        onReorderProjects,
        onRegenerateThumbnail,
      }),
    [
      currentFolderId,
      parentFolderId,
      childFolders,
      projects,
      manualOrder,
      sortBy,
      regeneratingThumbnailProjectPath,
      onNavigateUp,
      onCreateFolder,
      onEditFolder,
      onDeleteFolder,
      onOpenFolder,
      onMoveFolder,
      onSetSortBy,
      onReorderProjects,
      onRegenerateThumbnail,
    ]
  );
}
