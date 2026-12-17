import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { _reset, getSnapshot } from './registry';
import { useAppCommands } from './useAppCommands';

vi.mock('../contexts/ModalContext', () => ({ useOpenModal: () => vi.fn() }));
vi.mock('./useMigrationCommands', () => ({ useMigrationCommands: vi.fn() }));
vi.mock('./useIssueReportCommands', () => ({ useIssueReportCommands: vi.fn() }));
vi.mock('../lib/ide', () => ({
  checkIdeAvailability: vi.fn().mockResolvedValue({ vscode: false, cursor: false }),
  openInIde: vi.fn(),
  openInFinder: vi.fn(),
}));
vi.mock('../lib/project', () => ({ getDashboardProjects: vi.fn().mockResolvedValue([]) }));

describe('useAppCommands thumbnail action', () => {
  afterEach(() => _reset());

  it('starts feedback and delegates startup/readiness to thumbnail regeneration when server is off', async () => {
    let finishCapture: ((result: { thumbnailData: string; changed: boolean }) => void) | undefined;
    const regenerateProjectThumbnail = vi.fn(
      () =>
        new Promise<{ thumbnailData: string; changed: boolean }>((resolve) => {
          finishCapture = resolve;
        })
    );
    const showToast = vi.fn();
    renderHook(() =>
      useAppCommands({
        currentProject: {
          name: 'Example project',
          path: '/projects/example',
          thumbnail: null,
        },
        pinnedPaths: [],
        handleSelectProject: vi.fn(),
        handleBackToProjects: vi.fn(),
        handleCreateProject: vi.fn(),
        handleImportProject: vi.fn(),
        handleImportLocalFolder: vi.fn(),
        handleGitHubConnect: vi.fn(),
        handleRestartDevServer: vi.fn(),
        handleStartDevServer: vi.fn(),
        handleStopDevServer: vi.fn(),
        isDevServerRunning: () => false,
        regenerateProjectThumbnail,
        regeneratingThumbnailProjectPath: null,
        isEducationMode: false,
        setIsEducationMode: vi.fn(),
        compactWorkspaceToolbarEnabled: false,
        setCompactWorkspaceToolbarEnabled: vi.fn(),
        showToast,
      })
    );

    const command = getSnapshot().find(({ id }) => id === 'project.regenerateThumbnail');
    expect(command).toBeDefined();

    let run: Promise<void> | undefined;
    act(() => {
      run = Promise.resolve(command?.run()).then(() => undefined);
    });
    expect(showToast).toHaveBeenCalledWith('Regenerating project thumbnail…', 'info');
    expect(regenerateProjectThumbnail).toHaveBeenCalledWith('/projects/example', 'Example project');

    await act(async () => {
      finishCapture?.({ thumbnailData: 'data:image/png;base64,new', changed: true });
      await run;
    });
    expect(showToast).toHaveBeenLastCalledWith('Project thumbnail regenerated', 'success');
  });
});
