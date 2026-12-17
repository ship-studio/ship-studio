import { createRef, type ComponentProps } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { FolderInfo } from '../../lib/folders';
import type { DashboardProject } from '../../lib/project';
import { ProjectTableView } from './ProjectTableView';

const folder = (id: string, name: string): FolderInfo => ({
  id,
  name,
  parent_id: null,
  project_count: 0,
  preview_thumbnails: [],
  updated_at: 1,
});

const project: DashboardProject & { thumbnailData: string | null } = {
  name: 'Alpha',
  path: '/projects/alpha',
  thumbnail: null,
  thumbnailData: null,
  last_opened: null,
  git_branch: null,
  uncommitted_count: null,
  auto_accept_mode: null,
  hide_main_branch_warning: null,
  is_external: false,
  workspace_subpath: null,
  worktree_count: null,
};

describe('ProjectTableView selection', () => {
  it('selects visible folders and projects while keeping the back row unselectable', async () => {
    const parent = folder('parent', 'Parent');
    const child = { ...folder('child', 'Child'), parent_id: parent.id };
    const onToggleFolderSelection = vi.fn();
    const onToggleProjectSelection = vi.fn();
    const onSelectAllVisible = vi.fn();
    const props: ComponentProps<typeof ProjectTableView> = {
      items: [
        { key: 'folder:parent', kind: 'folder', folder: parent },
        { key: 'folder:child', kind: 'folder', folder: child },
        { key: project.path, kind: 'project', project },
      ],
      searchQuery: '',
      currentFolderId: parent.id,
      currentFolder: parent,
      parentFolder: null,
      gridRef: createRef<HTMLDivElement>(),
      onGridPointerDown: vi.fn(),
      onGridClickCapture: vi.fn(),
      onGridKeyDown: vi.fn(),
      onGridDragStart: vi.fn(),
      onGridLostPointerCapture: vi.fn(),
      activePath: null,
      activeMode: null,
      targetFolderId: null,
      targetRoot: false,
      canReorder: false,
      canDrag: false,
      isNavigatingFolder: false,
      isAway: () => false,
      folderNavigationPhase: null,
      onOpenFolder: vi.fn(async () => {}),
      onNavigateUp: vi.fn(async () => {}),
      onRenameFolder: vi.fn(),
      onDeleteFolder: vi.fn(),
      selectedProjectPaths: new Set(),
      selectedFolderIds: new Set(),
      allVisibleSelected: false,
      someVisibleSelected: false,
      onSelectAllVisible,
      onToggleProjectSelection,
      onToggleFolderSelection,
      onSelectProject: vi.fn(),
      onOpenProjectSettings: vi.fn(),
      onDeleteProject: vi.fn(),
      onRenameProject: vi.fn(),
      onToggleMainBranchWarning: vi.fn(),
      onOpenMoveModal: vi.fn(),
      onOpenMoveWorkspaceModal: vi.fn(),
      onExportAsTemplate: vi.fn(),
      onUploadThumbnail: vi.fn(),
      onRemoveProject: vi.fn(),
    };

    render(<ProjectTableView {...props} />);

    expect(
      screen.queryByRole('checkbox', { name: 'Select folder Parent' })
    ).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select folder Child' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Alpha' }));
    await userEvent.click(
      screen.getByRole('checkbox', { name: 'Select all visible folders and projects' })
    );

    expect(onToggleFolderSelection).toHaveBeenCalledWith('child');
    expect(onToggleProjectSelection).toHaveBeenCalledWith(project.path);
    expect(onSelectAllVisible).toHaveBeenCalledWith(true);
  });
});
