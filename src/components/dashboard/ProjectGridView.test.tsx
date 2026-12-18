import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ProjectGridView, type ProjectGridViewProps } from './ProjectGridView';

describe('ProjectGridView folder load failures', () => {
  it('keeps folder navigation available alongside retry', () => {
    const onNavigateUp = vi.fn();
    const onNavigateRoot = vi.fn();
    const props = {
      viewMode: 'grid',
      currentFolderId: 'folder-1',
      currentFolder: {
        id: 'folder-1',
        name: 'Design',
        parent_id: null,
        project_count: 0,
        preview_thumbnails: [],
        updated_at: 1,
      },
      parentFolder: null,
      folderContentsLoading: false,
      folderContentsError: 'folder read failed',
      onRetryFolderContents: vi.fn(),
      searchQuery: '',
      totalCount: 0,
      filteredFolders: [],
      filteredProjects: [],
      selectedProjectPaths: new Set<string>(),
      selectedFolderIds: new Set<string>(),
      allVisibleSelected: false,
      someVisibleSelected: false,
      onSelectAllVisible: vi.fn(),
      onToggleProjectSelection: vi.fn(),
      onToggleFolderSelection: vi.fn(),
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
      onOpenFolder: vi.fn(),
      onNavigateUp,
      onNavigateRoot,
      onRenameFolder: vi.fn(),
      onDeleteFolder: vi.fn(),
    } satisfies ProjectGridViewProps;

    render(<ProjectGridView {...props} />);

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'All Projects' }));
    expect(onNavigateUp).toHaveBeenCalledOnce();
    expect(onNavigateRoot).toHaveBeenCalledOnce();
  });
});
