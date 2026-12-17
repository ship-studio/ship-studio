import {
  ArrowDownIcon,
  ArrowUpIcon,
  EditIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  ResetIcon,
  TrashIcon,
} from '@/components/icons';
import type { Command } from '../../commands/types';
import type { DashboardProject } from '../../lib/project';
import type { FolderInfo } from '../../lib/folders';
import { createProjectGridOrder, folderGridItemKey } from '../../lib/project-grid-drag';
import type { SortOption } from './SearchAndSort';

export interface DashboardFolderCommandOptions {
  currentFolderId: string | null;
  parentFolderId: string | null;
  childFolders: FolderInfo[];
  projects: DashboardProject[];
  manualOrder: string[];
  sortBy: SortOption;
  regeneratingThumbnailProjectPath: string | null;
  onNavigateUp: () => void;
  onCreateFolder: () => void;
  onEditFolder: (folder: FolderInfo) => void;
  onDeleteFolder: (folder: FolderInfo) => void;
  onOpenFolder: (folderId: string) => void;
  onMoveFolder: (folderId: string, parentId: string | null) => Promise<void>;
  onSetSortBy: (sortBy: SortOption) => void;
  onReorderProjects: (orderedKeys: string[]) => void;
  onRegenerateThumbnail?: (projectPath: string, projectName: string) => void | Promise<void>;
}

const SORT_COMMANDS: { sortBy: SortOption; label: string; keywords: string[] }[] = [
  { sortBy: 'last_opened', label: 'Last opened', keywords: ['recent', 'activity'] },
  { sortBy: 'name', label: 'Name', keywords: ['alphabetical', 'a-z'] },
  { sortBy: 'manual', label: 'Manual', keywords: ['custom', 'reorder'] },
];

/** Builds the home palette contribution for dashboard folders, projects, and ordering. */
export function createDashboardFolderCommands(options: DashboardFolderCommandOptions): Command[] {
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
  const commands: Command[] = [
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
    ...childFolders.flatMap((folder) => [
      {
        id: `dashboard.folder.open.${folder.id}`,
        title: `Open folder ${folder.name}`,
        icon: <FolderOpenIcon size={14} />,
        category: 'navigation' as const,
        when: 'home' as const,
        keywords: ['folder', 'navigate', folder.name],
        run: () => onOpenFolder(folder.id),
      },
      {
        id: `dashboard.folder.edit.${folder.id}`,
        title: `Edit folder ${folder.name}`,
        icon: <EditIcon size={14} />,
        category: 'action' as const,
        when: 'home' as const,
        keywords: ['folder', 'description', 'icon', 'colour', 'color'],
        run: () => onEditFolder(folder),
      },
      {
        id: `dashboard.folder.delete.${folder.id}`,
        title: `Delete folder ${folder.name}`,
        icon: <TrashIcon size={14} />,
        category: 'action' as const,
        when: 'home' as const,
        keywords: ['folder', 'remove'],
        run: () => onDeleteFolder(folder),
      },
      ...(folder.parent_id != null
        ? [
            {
              id: `dashboard.folder.moveUp.${folder.id}`,
              title: `Move ${folder.name} up one level`,
              icon: <ArrowUpIcon size={14} />,
              category: 'action' as const,
              when: 'home' as const,
              keywords: ['folder', 'reorder', 'parent'],
              run: () => onMoveFolder(folder.id, parentFolderId).catch(() => undefined),
            },
          ]
        : []),
    ]),
    ...SORT_COMMANDS.map(({ sortBy: option, label, keywords }) => ({
      id: `dashboard.sort.${option}`,
      title: `Sort projects by ${label.toLowerCase()}`,
      category: 'action' as const,
      when: 'home' as const,
      keywords: ['sort', 'dashboard', ...keywords],
      run: () => onSetSortBy(option),
    })),
  ];

  if (onRegenerateThumbnail && !regeneratingThumbnailProjectPath) {
    commands.push(
      ...projects.map((project) => ({
        id: `dashboard.project.regenerateThumbnail.${encodeURIComponent(project.path)}`,
        title: `Regenerate thumbnail for ${project.name}`,
        icon: <ResetIcon size={14} />,
        category: 'action' as const,
        when: 'home' as const,
        keywords: ['project', 'thumbnail', 'refresh', project.path],
        run: () => onRegenerateThumbnail(project.path, project.name),
      }))
    );
  }

  const order = createProjectGridOrder(
    childFolders.map(({ id }) => id),
    projects.map(({ path }) => path),
    sortBy === 'manual' ? manualOrder : undefined
  );
  for (let index = 0; index < order.length; index += 1) {
    const key = order[index];
    if (key === undefined) continue;
    const folder = childFolders.find(({ id }) => folderGridItemKey(id) === key);
    const project = folder ? undefined : projects.find(({ path }) => path === key);
    const name = folder?.name ?? project?.name;
    const targetId = folder
      ? `folder.${folder.id}`
      : project
        ? `project.${encodeURIComponent(project.path)}`
        : null;
    if (!name || !targetId) continue;

    for (const [delta, label] of [
      [-1, 'up'],
      [1, 'down'],
    ] as const) {
      const destination = index + delta;
      if (destination < 0 || destination >= order.length) continue;
      const next = [...order];
      next.splice(index, 1);
      next.splice(destination, 0, key);
      commands.push({
        id: `dashboard.order.${targetId}.${label}`,
        title: `Move ${name} ${label}`,
        icon: delta < 0 ? <ArrowUpIcon size={14} /> : <ArrowDownIcon size={14} />,
        category: 'action',
        when: 'home',
        keywords: ['dashboard', 'order', 'reorder', 'move', name.toLowerCase()],
        run: () => onReorderProjects(next),
      });
    }
  }

  return commands;
}
