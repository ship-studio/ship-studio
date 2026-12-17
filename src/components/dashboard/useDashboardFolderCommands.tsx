import { ArrowUpIcon, EditIcon, FolderPlusIcon } from '@/components/icons';
import type { FolderInfo } from '../../lib/folders';
import { useCommands } from '../../commands/useCommands';

interface Options {
  currentFolderId: string | null;
  parentFolderId: string | null;
  childFolders: FolderInfo[];
  onNavigateUp: () => void;
  onCreateFolder: () => void;
  onEditFolder: (folder: FolderInfo) => void;
  onMoveFolder: (folderId: string, parentId: string | null) => Promise<void>;
}

/** Adds the dashboard folder actions to Cmd+K. */
export function useDashboardFolderCommands({
  currentFolderId,
  parentFolderId,
  childFolders,
  onNavigateUp,
  onCreateFolder,
  onEditFolder,
  onMoveFolder,
}: Options): void {
  useCommands(
    () => [
      {
        id: 'dashboard.folder.create',
        title: 'Create folder',
        icon: <FolderPlusIcon size={14} />,
        category: 'action',
        when: 'home',
        keywords: ['new', 'organize', 'projects'],
        run: onCreateFolder,
      },
      ...(currentFolderId
        ? [
            {
              id: 'dashboard.folder.goUp',
              title: 'Go to parent folder',
              icon: <ArrowUpIcon size={14} />,
              category: 'navigation' as const,
              when: 'home' as const,
              keywords: ['back', 'root', 'folder'],
              run: onNavigateUp,
            },
          ]
        : []),
      ...childFolders.map((folder) => ({
        id: `dashboard.folder.edit.${folder.id}`,
        title: `Edit folder ${folder.name}`,
        icon: <EditIcon size={14} />,
        category: 'action' as const,
        when: 'home' as const,
        keywords: ['folder', 'description', 'icon', 'colour', 'color'],
        run: () => onEditFolder(folder),
      })),
      ...childFolders
        .filter((folder) => folder.parent_id != null)
        .map((folder) => ({
          id: `dashboard.folder.moveUp.${folder.id}`,
          title: `Move ${folder.name} up one level`,
          icon: <ArrowUpIcon size={14} />,
          category: 'action' as const,
          when: 'home' as const,
          keywords: ['folder', 'reorder', 'parent'],
          run: () => onMoveFolder(folder.id, parentFolderId).catch(() => undefined),
        })),
    ],
    [
      childFolders,
      currentFolderId,
      onCreateFolder,
      onEditFolder,
      onMoveFolder,
      onNavigateUp,
      parentFolderId,
    ]
  );
}
