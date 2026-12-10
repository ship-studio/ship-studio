import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FilesPanel } from './FilesPanel';

const { invoke, treeState, toast, registerCommands } = vi.hoisted(() => ({
  invoke: vi.fn(),
  toast: vi.fn(),
  registerCommands: vi.fn(),
  treeState: {
    tree: [
      {
        name: 'src',
        path: 'src',
        isDirectory: true,
        size: 0,
        children: [
          { name: 'components', path: 'src/components', isDirectory: true, size: 0, children: [] },
          { name: 'lib', path: 'src/lib', isDirectory: true, size: 0, children: [] },
          { name: 'source.ts', path: 'src/source.ts', isDirectory: false, size: 1, children: [] },
          {
            name: 'move-target.ts',
            path: 'src/move-target.ts',
            isDirectory: false,
            size: 1,
            children: [],
          },
        ],
      },
    ],
    expandedPaths: new Set<string>(),
    selectedFilePath: null as string | null,
    isLoadingTree: false,
    treeError: null as string | null,
    toggleDirectory: vi.fn(),
    refreshTree: vi.fn(),
    expandAllDirectories: vi.fn(),
    collapseAllDirectories: vi.fn(),
    selectFile: vi.fn(),
    clearSelection: vi.fn(),
    revealFile: vi.fn(),
    isDirty: false,
    isSaving: false,
    isLoadingFile: false,
    expandDirectory: vi.fn(),
    remapExpandedEntry: vi.fn(),
    remapSelectedEntry: vi.fn(),
    beginEntryMove: vi.fn(() => true),
    endEntryMove: vi.fn(),
    removeExpandedEntry: vi.fn(),
  },
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/path', () => ({
  join: vi.fn((...parts: string[]) => Promise.resolve(parts.join('/'))),
}));
vi.mock('./FileTreeContext', () => ({ useSharedFileTree: () => treeState }));
vi.mock('../primitives/DockablePanel', () => ({
  DockablePanel: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../../contexts/PanelDockContext', () => ({
  usePanelDockBinding: () => ({}),
  usePanelDock: () => ({ layout: { columns: [] }, setDocked: vi.fn() }),
}));
vi.mock('../../contexts/ToastContext', () => ({ useOptionalToast: () => ({ showToast: toast }) }));
vi.mock('../../hooks/useCopyToClipboard', () => ({
  useCopyToClipboard: () => ({ copy: vi.fn(() => Promise.resolve(true)) }),
}));
vi.mock('../../commands/useCommands', () => ({ useCommands: registerCommands }));
vi.mock('../../lib/workspaceLayout', () => ({ isDocked: () => false }));

describe('FilesPanel context actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerCommands.mockImplementation(() => {});
    treeState.expandedPaths = new Set();
    treeState.selectedFilePath = null;
    invoke.mockImplementation((command: string) => {
      if (command === 'create_project_entry') return Promise.resolve('src/new-file.txt');
      if (command === 'wrap_project_entry') return Promise.resolve('src/New Folder/source.ts');
      if (command === 'move_project_entry') return Promise.resolve('src/lib/move-target.ts');
      return Promise.resolve(undefined);
    });
  });

  it('registers project-root create commands without a selected entry', () => {
    render(<FilesPanel projectPath="/project" visible onClose={vi.fn()} onSelectFile={vi.fn()} />);
    const buildCommands = registerCommands.mock.calls[0][0] as () => Array<{
      id: string;
      run: () => void;
    }>;
    const commands = buildCommands();
    expect(commands.map(({ id }) => id)).toContain('files.newFile');
    expect(commands.map(({ id }) => id)).toContain('files.newFolder');
    act(() => commands.find(({ id }) => id === 'files.newFolder')?.run());
    expect(screen.getByRole('textbox', { name: 'Entry name' })).toBeInTheDocument();
  });

  it('registers Rename for the selected entry in the command palette', async () => {
    treeState.selectedFilePath = 'src/source.ts';
    render(<FilesPanel projectPath="/project" visible onClose={vi.fn()} onSelectFile={vi.fn()} />);
    const lastRegistration = registerCommands.mock.calls.length - 1;
    const buildCommands = registerCommands.mock.calls[lastRegistration]?.[0] as () => Array<{
      id: string;
      run: () => Promise<void> | void;
    }>;
    const rename = buildCommands().find(({ id }) => id === 'files.renameSelected');
    expect(rename).toBeDefined();
    await act(async () => {
      await Promise.resolve(rename?.run());
    });
    expect(screen.getByRole('textbox', { name: 'Entry name' })).toHaveValue('source.ts');
  });

  it('opens the row menu by keyboard, creates a file, and confirms permanent deletion', async () => {
    render(<FilesPanel projectPath="/project" visible onClose={vi.fn()} onSelectFile={vi.fn()} />);

    const folder = screen.getByRole('treeitem', { name: 'src' });
    fireEvent.keyDown(folder, { key: 'F10', shiftKey: true });
    fireEvent.click(screen.getByRole('menuitem', { name: 'New File…' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Entry name' }), {
      target: { value: 'new-file.txt' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('create_project_entry', {
        projectPath: '/project',
        directoryPath: 'src',
        name: 'new-file.txt',
        isDirectory: false,
      })
    );

    fireEvent.contextMenu(folder, { clientX: 20, clientY: 40 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    expect(screen.getByText(/will be permanently deleted/)).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith('delete_project_entry', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('delete_project_entry', {
        projectPath: '/project',
        entryPath: 'src',
      })
    );
  });

  it('wraps a selected entry and offers unfiltered sibling folders as move targets', async () => {
    treeState.expandedPaths = new Set(['src']);
    render(<FilesPanel projectPath="/project" visible onClose={vi.fn()} onSelectFile={vi.fn()} />);

    const source = screen.getByRole('treeitem', { name: 'source.ts' });
    fireEvent.contextMenu(source, { clientX: 20, clientY: 40 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add to New Folder…' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Entry name' }), {
      target: { value: 'archive' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Move into folder' }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('wrap_project_entry', {
        projectPath: '/project',
        entryPath: 'src/source.ts',
        folderName: 'archive',
      })
    );
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Move into folder' })).not.toBeInTheDocument()
    );

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search project files' }), {
      target: { value: 'move-target.ts' },
    });
    const moveTarget = screen.getByRole('treeitem', { name: 'move-target.ts' });
    fireEvent.contextMenu(moveTarget, { clientX: 20, clientY: 40 });
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Move to Folder…' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'lib' }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('move_project_entry', {
        projectPath: '/project',
        entryPath: 'src/move-target.ts',
        directoryPath: 'src/lib',
      })
    );
  });

  it('moves a file into a folder with the keyboard drag interaction', async () => {
    treeState.expandedPaths = new Set(['src']);
    render(<FilesPanel projectPath="/project" visible onClose={vi.fn()} onSelectFile={vi.fn()} />);

    const source = screen.getByRole('treeitem', { name: 'source.ts' });
    fireEvent.keyDown(source, { key: ' ' });
    fireEvent.keyDown(source, { key: 'ArrowUp' });
    fireEvent.keyDown(source, { key: ' ' });

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('move_project_entry', {
        projectPath: '/project',
        entryPath: 'src/source.ts',
        directoryPath: 'src/lib',
      })
    );
  });

  it('moves a nested entry to the project root with the keyboard drag interaction', async () => {
    treeState.expandedPaths = new Set(['src']);
    render(<FilesPanel projectPath="/project" visible onClose={vi.fn()} onSelectFile={vi.fn()} />);

    const source = screen.getByRole('treeitem', { name: 'source.ts' });
    fireEvent.keyDown(source, { key: ' ' });
    fireEvent.keyDown(source, { key: 'End' });
    fireEvent.keyDown(source, { key: ' ' });

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('move_project_entry', {
        projectPath: '/project',
        entryPath: 'src/source.ts',
        directoryPath: '',
      })
    );
  });

  it('offers creation on folder rows and the list background, but not file rows', async () => {
    treeState.expandedPaths = new Set(['src']);
    render(<FilesPanel projectPath="/project" visible onClose={vi.fn()} onSelectFile={vi.fn()} />);

    fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'src' }), {
      clientX: 20,
      clientY: 40,
    });
    expect(screen.getByRole('menuitem', { name: 'New File…' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'New Folder…' })).toBeInTheDocument();

    const file = screen.getByRole('treeitem', { name: 'source.ts' });
    fireEvent.contextMenu(file, { clientX: 20, clientY: 40 });
    expect(screen.queryByRole('menuitem', { name: 'New File…' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'New Folder…' })).not.toBeInTheDocument();

    fireEvent.contextMenu(screen.getByRole('region', { name: 'Project files' }), {
      clientX: 20,
      clientY: 40,
    });
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent?.trim())).toEqual([
      'New File…',
      'New Folder…',
    ]);

    fireEvent.click(screen.getByRole('menuitem', { name: 'New Folder…' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Entry name' }), {
      target: { value: 'root-folder' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('create_project_entry', {
        projectPath: '/project',
        directoryPath: '',
        name: 'root-folder',
        isDirectory: true,
      })
    );
  });
});
