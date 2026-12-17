import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { _reset, getSnapshot } from '../../commands/registry';
import type { FolderInfo } from '../../lib/folders';
import type { DashboardProject } from '../../lib/project';
import { useDashboardBulkActions } from './useDashboardBulkActions';

const project: DashboardProject = {
  name: 'Alpha',
  path: '/projects/alpha',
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

const folder: FolderInfo = {
  id: 'folder-1',
  name: 'Design',
  parent_id: null,
  project_count: 0,
  preview_thumbnails: [],
  updated_at: 1,
};

afterEach(() => _reset());

describe('useDashboardBulkActions', () => {
  it('registers scoped palette actions and prunes mixed selection when items leave the view', async () => {
    const props = {
      filteredProjects: [project],
      filteredFolders: [folder],
      loadAll: vi.fn(async () => {}),
      loadFolders: vi.fn(async () => {}),
      showToast: vi.fn(),
      viewMode: 'list' as const,
    };
    const { result, rerender } = renderHook(
      ({ filteredProjects, filteredFolders }) =>
        useDashboardBulkActions({ ...props, filteredProjects, filteredFolders }),
      {
        initialProps: {
          filteredProjects: props.filteredProjects,
          filteredFolders: props.filteredFolders,
        },
      }
    );

    act(() => {
      result.current.handleToggleFolderSelection(folder.id);
      result.current.handleToggleProjectSelection(project.path);
    });

    expect(result.current.selectedCount).toBe(2);
    await waitFor(() => {
      const commands = getSnapshot();
      expect(commands.map((command) => command.id)).toEqual(
        expect.arrayContaining([
          'dashboard.selection.clear',
          'dashboard.selection.editFolders',
          'dashboard.selection.removeProjects',
          'dashboard.selection.deleteProjects',
        ])
      );
      expect(
        commands.find((command) => command.id === 'dashboard.selection.removeProjects')?.title
      ).toContain('project from Ship Studio');
    });

    act(() => result.current.handleBeginBulkProjectAction('remove'));
    await waitFor(() =>
      expect(result.current.bulkConfirm?.projects.map((selected) => selected.path)).toEqual([
        project.path,
      ])
    );

    rerender({ filteredProjects: [], filteredFolders: [] });
    await waitFor(() => expect(result.current.selectedCount).toBe(0));
  });
});
