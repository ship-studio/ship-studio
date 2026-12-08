import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FileTreeNode } from '../../lib/code';
import { fileManagerName } from '../../lib/setup';
import { FileTree } from './FileTree';

const directory: FileTreeNode = {
  name: 'src',
  path: 'src',
  isDirectory: true,
  size: 0,
  children: [
    {
      name: 'App.tsx',
      path: 'src/App.tsx',
      isDirectory: false,
      size: 12,
      children: [],
    },
  ],
};

describe('FileTree', () => {
  it('shows the open folder icon for expanded directories', () => {
    const { rerender } = render(
      <FileTree
        nodes={[directory]}
        expandedPaths={new Set()}
        selectedFilePath={null}
        onToggleDirectory={vi.fn()}
        onSelectFile={vi.fn()}
        onEntryAction={vi.fn()}
      />
    );

    const directoryRow = screen.getByRole('treeitem', { name: 'src' });
    expect(directoryRow.querySelector('[data-icon-name="FolderIcon"]')).toBeInTheDocument();
    expect(directoryRow.querySelector('[data-icon-name="FolderOpenIcon"]')).not.toBeInTheDocument();

    rerender(
      <FileTree
        nodes={[directory]}
        expandedPaths={new Set(['src'])}
        selectedFilePath={null}
        onToggleDirectory={vi.fn()}
        onSelectFile={vi.fn()}
        onEntryAction={vi.fn()}
      />
    );

    const expandedDirectoryRow = screen.getByRole('treeitem', { name: 'src' });
    expect(
      expandedDirectoryRow.querySelector('[data-icon-name="FolderOpenIcon"]')
    ).toBeInTheDocument();
    expect(
      expandedDirectoryRow.querySelector('[data-icon-name="FolderIcon"]')
    ).not.toBeInTheDocument();
  });

  it('toggles a collapsed directory when its row is activated', () => {
    const onToggleDirectory = vi.fn();

    render(
      <FileTree
        nodes={[directory]}
        expandedPaths={new Set()}
        selectedFilePath={null}
        onToggleDirectory={onToggleDirectory}
        onSelectFile={vi.fn()}
        onEntryAction={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('treeitem', { name: 'src' }));

    expect(onToggleDirectory).toHaveBeenCalledWith('src');
  });

  it('selects a file when its row is activated', () => {
    const onSelectFile = vi.fn();

    render(
      <FileTree
        nodes={[directory]}
        expandedPaths={new Set(['src'])}
        selectedFilePath={null}
        onToggleDirectory={vi.fn()}
        onSelectFile={onSelectFile}
        onEntryAction={vi.fn()}
      />
    );

    const fileRow = screen.getByRole('treeitem', { name: 'App.tsx' });
    const chevronSlot = fileRow.querySelector('.file-tree-chevron');

    expect(chevronSlot).toBeInTheDocument();
    expect(chevronSlot).toBeEmptyDOMElement();

    fireEvent.click(fileRow);

    expect(onSelectFile).toHaveBeenCalledWith('src/App.tsx');
  });

  it('opens the row context menu by mouse and keyboard and dispatches file actions', () => {
    const onEntryAction = vi.fn();
    render(
      <FileTree
        nodes={[directory]}
        expandedPaths={new Set(['src'])}
        selectedFilePath={null}
        onToggleDirectory={vi.fn()}
        onSelectFile={vi.fn()}
        onEntryAction={onEntryAction}
      />
    );

    const fileRow = screen.getByRole('treeitem', { name: 'App.tsx' });
    fireEvent.contextMenu(fileRow, { clientX: 40, clientY: 60 });
    expect(
      screen.getByRole('menuitem', { name: `Show in ${fileManagerName()}` })
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in Code' }));
    expect(onEntryAction).toHaveBeenCalledWith('open', directory.children[0]);

    fireEvent.keyDown(fileRow, { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menuitem', { name: 'Copy Relative Path' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy Relative Path' }));
    expect(onEntryAction).toHaveBeenLastCalledWith('copy-relative-path', directory.children[0]);
  });
});
