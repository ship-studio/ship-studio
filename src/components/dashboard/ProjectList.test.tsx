/**
 * The dashboard list's loading contract.
 *
 * `loading` started as `useState(true)` and was only ever cleared when
 * `loadAll`'s promise settled, so a backend call that never came back left
 * "Loading projects…" on screen forever with nothing to click. These tests
 * pin the two ways out of the spinner: a rejection, and a hang.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const mocks = vi.hoisted(() => ({
  getDashboardProjects: vi.fn(),
  getProjectThumbnail: vi.fn(),
  listFolders: vi.fn(),
  createFolder: vi.fn(),
  getFiledProjectPaths: vi.fn(),
  getFolderProjects: vi.fn(),
  moveProjectToFolder: vi.fn(),
  moveFolder: vi.fn(),
  dropSettled: vi.fn(),
  showToast: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../lib/logger', () => ({ logger: mocks.logger }));

vi.mock('../../lib/project', () => ({
  getDashboardProjects: mocks.getDashboardProjects,
  getProjectThumbnail: mocks.getProjectThumbnail,
  setHideMainBranchWarning: vi.fn(),
  uploadProjectThumbnail: vi.fn(),
  renameProject: vi.fn(),
  exportProjectAsTemplate: vi.fn(),
}));

vi.mock('../../lib/folders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/folders')>()),
  listFolders: mocks.listFolders,
  createFolder: mocks.createFolder,
  renameFolder: vi.fn(),
  deleteFolder: vi.fn(),
  getFiledProjectPaths: mocks.getFiledProjectPaths,
  getFolderProjects: mocks.getFolderProjects,
  getFolder: vi.fn(),
  moveProjectToFolder: mocks.moveProjectToFolder,
  moveFolder: mocks.moveFolder,
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ label: 'main', listen: vi.fn().mockResolvedValue(() => {}) }),
}));

vi.mock('../../lib/analytics', () => ({ trackEvent: vi.fn(), trackError: vi.fn() }));
vi.mock('../../lib/accounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/accounts')>()),
  moveProjectToAccount: vi.fn(),
  getProjectAccountId: vi.fn(),
}));

// Side panels are not under test; stub them so their own data fetching can
// neither fail the render nor be mistaken for the list's loading state.
vi.mock('./AgentsPanel', () => ({ AgentsPanel: () => null }));
vi.mock('./MachineToolsPanel', () => ({ MachineToolsPanel: () => null }));
vi.mock('./GitHubCalendar', () => ({ GitHubCalendar: () => null }));
vi.mock('../../contexts/ModalContext', () => ({
  useModal: () => ({ isOpen: false, open: vi.fn(), close: vi.fn() }),
  useOpenModal: () => vi.fn(),
}));
vi.mock('../../contexts/ToastContext', () => ({
  useOptionalToast: () => ({ showToast: mocks.showToast }),
}));
vi.mock('../../hooks/useActiveAccount', () => ({
  useActiveAccount: () => ({ activeAccount: null, accounts: [] }),
}));
vi.mock('../../hooks/useDashboardVisibility', () => ({
  useDashboardVisibility: () => ({
    dashboardHeaderHidden: true,
    calendarHidden: true,
    slackCtaHidden: true,
    hideDashboardHeader: vi.fn(),
    hideCalendar: vi.fn(),
    hideSlackCta: vi.fn(),
    setDashboardHeaderHidden: vi.fn(),
    setCalendarHidden: vi.fn(),
    setSlackCtaHidden: vi.fn(),
  }),
}));
vi.mock('../../hooks/useProjectViewModeCommands', () => ({
  useProjectViewModeCommands: () => {},
}));
vi.mock('../../hooks/useProjectRemovalActions', () => ({
  useProjectRemovalActions: () => ({
    removeTarget: null,
    setRemoveTarget: vi.fn(),
    deleteTarget: null,
    setDeleteTarget: vi.fn(),
    removing: false,
    deleting: false,
    confirmRemove: vi.fn(),
    confirmDelete: vi.fn(),
  }),
}));

// The grid is not under test here; stub it so a failing render inside it can
// never be mistaken for the loading state under test.
vi.mock('./ProjectGridView', () => ({
  ProjectGridView: ({
    filteredProjects,
    filteredFolders,
    totalCount,
    onDropProjectIntoFolder,
    onReorderProjects,
    onOpenFolder,
  }: {
    filteredProjects: { name: string }[];
    filteredFolders: { id: string; name: string }[];
    totalCount: number;
    onDropProjectIntoFolder?: (projectPath: string, folderId: string) => Promise<void>;
    onReorderProjects?: (orderedPaths: string[]) => void;
    onOpenFolder: (folderId: string) => void;
  }) => (
    <div data-testid="grid" data-total-count={totalCount}>
      {filteredProjects.map((p) => p.name).join(',')}
      {filteredFolders.map((folder) => (
        <button key={folder.id} onClick={() => onOpenFolder(folder.id)}>
          Open folder {folder.name}
        </button>
      ))}
      {onReorderProjects && (
        <button onClick={() => onReorderProjects(['folder:folder-1', '/p/alpha'])}>
          Reorder mixed items
        </button>
      )}
      {onDropProjectIntoFolder && (
        <button
          onClick={() =>
            void onDropProjectIntoFolder('/p/alpha', 'folder-1').then(
              () => {
                mocks.dropSettled(null);
              },
              (error) => {
                mocks.dropSettled(error);
              }
            )
          }
        >
          Drop into folder
        </button>
      )}
    </div>
  ),
}));

import { ProjectList } from './ProjectList';

/** The spinner's own copy. Matched exactly, because the timeout error text
 *  also starts with "Loading projects" and a loose regex would let the
 *  spinner-is-gone assertion pass for the wrong reason. */
const SPINNER_LABEL = 'Loading projects...';

function renderList() {
  return render(<ProjectList onSelectProject={vi.fn()} onCreateProject={vi.fn()} />);
}

describe('ProjectList loading state', () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.getProjectThumbnail.mockResolvedValue(null);
    mocks.listFolders.mockReset().mockResolvedValue([]);
    mocks.createFolder.mockReset().mockResolvedValue({ id: 'new-folder' });
    mocks.getFiledProjectPaths.mockReset().mockResolvedValue([]);
    mocks.getFolderProjects.mockReset().mockResolvedValue([]);
    mocks.moveProjectToFolder.mockReset();
    mocks.dropSettled.mockReset();
    mocks.showToast.mockClear();
    mocks.getDashboardProjects.mockReset();
    mocks.logger.error.mockClear();
    mocks.logger.warn.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders the list once the scan resolves', async () => {
    mocks.getDashboardProjects.mockResolvedValue([
      { name: 'alpha', path: '/p/alpha', thumbnail: null, last_opened: 2, is_external: false },
    ]);
    renderList();
    expect(await screen.findByTestId('grid')).toHaveTextContent('alpha');
    expect(screen.queryByText(SPINNER_LABEL)).not.toBeInTheDocument();
  });

  it('keeps the first project for each exact path before loading thumbnails', async () => {
    const duplicatePathProjects = Array.from({ length: 6 }, (_, index) => ({
      name: index === 0 ? 'alpha' : `duplicate-${index}`,
      path: '/p/alpha',
      thumbnail: index === 0 ? 'first-thumbnail' : 'later-thumbnail',
      last_opened: index,
      is_external: false,
    }));
    mocks.getDashboardProjects.mockResolvedValue([
      ...duplicatePathProjects,
      {
        name: 'alpha',
        path: '/p/other-alpha',
        thumbnail: 'other-thumbnail',
        last_opened: 1,
        is_external: false,
      },
    ]);

    renderList();

    expect(await screen.findByTestId('grid')).toHaveAttribute('data-total-count', '2');
    expect(screen.getByTestId('grid')).toHaveTextContent('alpha');
    expect(screen.getByTestId('grid')).not.toHaveTextContent('duplicate-5');
    expect(mocks.getProjectThumbnail.mock.calls).toEqual([['/p/alpha'], ['/p/other-alpha']]);
  });

  it('moves a dropped project and refreshes without surfacing a loading state', async () => {
    mocks.getDashboardProjects.mockResolvedValue([
      { name: 'alpha', path: '/p/alpha', thumbnail: null, last_opened: 2, is_external: false },
    ]);
    mocks.moveProjectToFolder.mockResolvedValue(undefined);
    renderList();

    await userEvent.click(await screen.findByRole('button', { name: 'Drop into folder' }));

    await waitFor(() =>
      expect(mocks.moveProjectToFolder).toHaveBeenCalledWith('/p/alpha', 'folder-1')
    );
    expect(mocks.getDashboardProjects).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(SPINNER_LABEL)).not.toBeInTheDocument();
  });

  it('shows direct child folders inside nested folders even when they contain no projects', async () => {
    localStorage.setItem('ship-studio-project-view-mode', 'list');
    mocks.getDashboardProjects.mockResolvedValue([]);
    mocks.listFolders.mockResolvedValue([
      {
        id: 'child',
        name: 'Child',
        parent_id: 'parent',
        project_count: 0,
        preview_thumbnails: [],
        updated_at: 2,
      },
      {
        id: 'parent',
        name: 'Parent',
        parent_id: null,
        project_count: 0,
        preview_thumbnails: [],
        updated_at: 1,
      },
    ]);
    renderList();

    await userEvent.click(await screen.findByRole('button', { name: 'Open folder Parent' }));

    expect(await screen.findByRole('button', { name: 'Open folder Child' })).toBeInTheDocument();
    expect(screen.getByTestId('grid')).toHaveAttribute('data-total-count', '1');
    expect(screen.getByText('Parent')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'All Projects' }));
    expect(await screen.findByRole('button', { name: 'Open folder Parent' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open folder Child' })).not.toBeInTheDocument();
  });

  it('creates a new folder under the folder currently being viewed', async () => {
    mocks.getDashboardProjects.mockResolvedValue([]);
    mocks.listFolders.mockResolvedValue([
      {
        id: 'parent',
        name: 'Parent',
        parent_id: null,
        project_count: 0,
        preview_thumbnails: [],
        updated_at: 1,
      },
    ]);
    renderList();

    await userEvent.click(await screen.findByRole('button', { name: 'Open folder Parent' }));
    await userEvent.click(screen.getByRole('button', { name: 'New Folder' }));
    await userEvent.type(screen.getByLabelText('Folder name'), 'Nested folder');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() =>
      expect(mocks.createFolder).toHaveBeenCalledWith('Nested folder', 'parent', {
        description: null,
        icon: null,
        color: null,
      })
    );
  });

  it('switches to Manual and persists mixed folder and project order after reordering', async () => {
    mocks.getDashboardProjects.mockResolvedValue([
      { name: 'alpha', path: '/p/alpha', thumbnail: null, last_opened: 2, is_external: false },
    ]);
    renderList();

    await userEvent.click(await screen.findByRole('button', { name: 'Reorder mixed items' }));

    expect(await screen.findByRole('button', { name: 'Manual' })).toBeInTheDocument();
    expect(
      JSON.parse(localStorage.getItem('ship-studio-project-order-v1:default:root') ?? 'null')
    ).toEqual(['folder:folder-1', '/p/alpha']);
  });

  it('reports and rejects a failed folder drop', async () => {
    mocks.getDashboardProjects.mockResolvedValue([
      { name: 'alpha', path: '/p/alpha', thumbnail: null, last_opened: 2, is_external: false },
    ]);
    mocks.moveProjectToFolder.mockRejectedValue(new Error('folder unavailable'));
    renderList();

    await userEvent.click(await screen.findByRole('button', { name: 'Drop into folder' }));

    await waitFor(() =>
      expect(mocks.showToast).toHaveBeenCalledWith(
        expect.stringContaining('folder unavailable'),
        'error'
      )
    );
    expect(mocks.dropSettled).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'folder unavailable' })
    );
    expect(mocks.getDashboardProjects).toHaveBeenCalledTimes(1);
  });

  it('does not show the full loading state while a drop refresh is pending', async () => {
    let resolveRefresh!: (
      projects: {
        name: string;
        path: string;
        thumbnail: null;
        last_opened: number;
        is_external: boolean;
      }[]
    ) => void;
    mocks.getDashboardProjects
      .mockResolvedValueOnce([
        { name: 'alpha', path: '/p/alpha', thumbnail: null, last_opened: 2, is_external: false },
      ])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          })
      );
    mocks.moveProjectToFolder.mockResolvedValue(undefined);
    renderList();

    await userEvent.click(await screen.findByRole('button', { name: 'Drop into folder' }));
    await waitFor(() => expect(mocks.getDashboardProjects).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(SPINNER_LABEL)).not.toBeInTheDocument();
    resolveRefresh([
      { name: 'alpha', path: '/p/alpha', thumbnail: null, last_opened: 2, is_external: false },
    ]);
    await waitFor(() => expect(screen.getByTestId('grid')).toHaveTextContent('alpha'));
  });

  it('shows a retryable error instead of an empty grid when the scan rejects', async () => {
    mocks.getDashboardProjects.mockRejectedValueOnce({
      type: 'Other',
      message: 'projects folder is on a disconnected volume',
    });
    renderList();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Couldn’t load your projects/i);
    expect(alert).toHaveTextContent(/disconnected volume/i);
    expect(screen.queryByTestId('grid')).not.toBeInTheDocument();

    // Retry re-runs the scan and replaces the error with the list.
    mocks.getDashboardProjects.mockResolvedValueOnce([
      { name: 'beta', path: '/p/beta', thumbnail: null, last_opened: 1, is_external: false },
    ]);
    await userEvent.click(screen.getByRole('button', { name: /try again/i }));

    expect(await screen.findByTestId('grid')).toHaveTextContent('beta');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('logs a backend-Expected TCC denial as a warning, not a bug (issue #1139)', async () => {
    const message =
      "Ship Studio isn't allowed to read your projects folder (<redacted>). Grant access in System Settings → Privacy & Security → Files & Folders (or Full Disk Access), then reload the dashboard.";
    mocks.getDashboardProjects.mockRejectedValueOnce({ type: 'Other', message, expected: true });
    renderList();

    // The backend's own actionable text still reaches the user.
    expect(await screen.findByRole('alert')).toHaveTextContent(/Full Disk Access/);
    expect(mocks.logger.warn).toHaveBeenCalledWith('Failed to load projects', { error: message });
    expect(mocks.logger.error).not.toHaveBeenCalledWith(
      'Failed to load projects',
      expect.anything()
    );
  });

  it('still reports an unclassified scan failure as an error', async () => {
    mocks.getDashboardProjects.mockRejectedValueOnce({
      type: 'Other',
      message: 'projects folder is on a disconnected volume',
    });
    renderList();

    await screen.findByRole('alert');
    expect(mocks.logger.error).toHaveBeenCalledWith('Failed to load projects', {
      error: 'projects folder is on a disconnected volume',
    });
  });

  it('gives up on a scan that never comes back rather than spinning forever', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // Never settles — the shape that produced the unbounded spinner.
    mocks.getDashboardProjects.mockReturnValue(new Promise(() => {}));
    renderList();

    expect(await screen.findByText(SPINNER_LABEL)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(41_000);
    });

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(/took longer than 40 seconds/i);
    // The raw TimeoutError text is a log line, not a sentence for a user.
    expect(screen.getByRole('alert')).not.toHaveTextContent(/40000ms/);
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
    expect(screen.queryByText(SPINNER_LABEL)).not.toBeInTheDocument();
  });

  it('gives up when the folder calls are the ones that hang', async () => {
    // Watched happen. On a machine where the backend stalled, the scan timed
    // out and logged its error on schedule — and the spinner stayed up anyway,
    // forever, which is the exact symptom the timeout was added to remove.
    //
    // `loadAll` awaits the scan and the folder calls together, and only the
    // scan was bounded. A folder call that never settles keeps `loading` true,
    // and `loading` deliberately wins over `loadError`, so the error that was
    // already set could never be shown.
    //
    // Every test above resolved the folder mocks instantly, which is why none
    // of them could see it.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.getDashboardProjects.mockRejectedValueOnce({
      type: 'Other',
      message: 'projects folder is on a disconnected volume',
    });
    mocks.listFolders.mockReturnValue(new Promise(() => {}));
    renderList();

    expect(await screen.findByText(SPINNER_LABEL)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(41_000);
    });

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(/disconnected volume/i);
    expect(screen.queryByText(SPINNER_LABEL)).not.toBeInTheDocument();
  });
});
