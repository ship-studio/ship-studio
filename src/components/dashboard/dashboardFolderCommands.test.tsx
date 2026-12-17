import { describe, expect, it, vi } from 'vitest';
import type { DashboardProject } from '../../lib/project';
import type { FolderInfo } from '../../lib/folders';
import {
  createDashboardFolderCommands,
  type DashboardFolderCommandOptions,
} from './dashboardFolderCommands';

const folder: FolderInfo = {
  id: 'folder-a',
  name: 'Alpha',
  parent_id: 'parent',
  project_count: 0,
  preview_thumbnails: [],
  updated_at: 0,
};

function project(path: string, name: string): DashboardProject {
  return {
    name,
    path,
    thumbnail: null,
    last_opened: null,
    git_branch: null,
    uncommitted_count: null,
    auto_accept_mode: null,
    hide_main_branch_warning: null,
    is_external: false,
    workspace_subpath: null,
    worktree_count: null,
  };
}

function makeOptions(overrides: Partial<DashboardFolderCommandOptions> = {}) {
  return {
    currentFolderId: 'parent',
    parentFolderId: null,
    childFolders: [folder],
    projects: [project('/projects/a', 'A'), project('/projects/b', 'B')],
    manualOrder: ['/projects/a', 'folder:folder-a', '/projects/b'],
    sortBy: 'manual' as const,
    regeneratingThumbnailProjectPath: null,
    onNavigateUp: vi.fn(),
    onCreateFolder: vi.fn(),
    onEditFolder: vi.fn(),
    onDeleteFolder: vi.fn(),
    onOpenFolder: vi.fn(),
    onMoveFolder: vi.fn(async () => {}),
    onSetSortBy: vi.fn(),
    onReorderProjects: vi.fn(),
    onRegenerateThumbnail: vi.fn(),
    ...overrides,
  } satisfies DashboardFolderCommandOptions;
}

describe('createDashboardFolderCommands', () => {
  it('opens folders and sends deletion through the existing confirmation callback', async () => {
    const options = makeOptions();
    const commands = createDashboardFolderCommands(options);

    await commands.find(({ id }) => id === 'dashboard.folder.open.folder-a')?.run();
    await commands.find(({ id }) => id === 'dashboard.folder.delete.folder-a')?.run();

    expect(options.onOpenFolder).toHaveBeenCalledWith('folder-a');
    expect(options.onDeleteFolder).toHaveBeenCalledWith(folder);
  });

  it('offers Manual sorting and accessible moves across folders and projects', async () => {
    const options = makeOptions();
    const commands = createDashboardFolderCommands(options);

    await commands.find(({ id }) => id === 'dashboard.sort.manual')?.run();
    await commands.find(({ id }) => id === 'dashboard.order.folder.folder-a.up')?.run();

    expect(options.onSetSortBy).toHaveBeenCalledWith('manual');
    expect(options.onReorderProjects).toHaveBeenCalledWith([
      'folder:folder-a',
      '/projects/a',
      '/projects/b',
    ]);
    expect(commands.some(({ id }) => id === 'dashboard.order.project.%2Fprojects%2Fa.down')).toBe(
      true
    );
    expect(commands.some(({ id }) => id === 'project.regenerateThumbnail')).toBe(false);
  });

  it('targets thumbnail regeneration to each dashboard project', async () => {
    const options = makeOptions();
    const commands = createDashboardFolderCommands(options);

    await commands
      .find(({ id }) => id === 'dashboard.project.regenerateThumbnail.%2Fprojects%2Fb')
      ?.run();

    expect(options.onRegenerateThumbnail).toHaveBeenCalledWith('/projects/b', 'B');
  });
});
