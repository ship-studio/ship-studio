import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

function pointer(type: string, x: number, y: number) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    button: { value: 0 },
    pointerId: { value: 1 },
    pointerType: { value: 'mouse' },
    clientX: { value: x },
    clientY: { value: y },
  });
  return event;
}

function mockTreeTargetRects(container: HTMLElement) {
  const positions: Record<string, number> = {
    '-1': 0,
    src: 30,
    'src/archive': 60,
    'src/source.ts': 90,
  };
  for (const item of container.querySelectorAll<HTMLElement>('[data-drag-sort-item]')) {
    const id = item.getAttribute('data-drag-sort-id') ?? '';
    const top = positions[id] ?? 150;
    const target = item.querySelector<HTMLElement>('[data-drag-sort-target-element]');
    if (!target) continue;
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top,
      right: 200,
      bottom: top + 24,
      width: 200,
      height: 24,
    } as DOMRect);
  }
}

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
        onDropEntry={vi.fn(() => Promise.resolve())}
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
        onDropEntry={vi.fn(() => Promise.resolve())}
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
        onDropEntry={vi.fn(() => Promise.resolve())}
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
        onDropEntry={vi.fn(() => Promise.resolve())}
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
        onDropEntry={vi.fn(() => Promise.resolve())}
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

  it('highlights a folder drop target and moves an entry with a pointer drag', async () => {
    const onDropEntry = vi.fn(() => Promise.resolve());
    const archive: FileTreeNode = {
      name: 'archive',
      path: 'src/archive',
      isDirectory: true,
      size: 0,
      children: [],
    };
    const source: FileTreeNode = {
      name: 'source.ts',
      path: 'src/source.ts',
      isDirectory: false,
      size: 1,
      children: [],
    };
    const tree: FileTreeNode = {
      ...directory,
      children: [archive, source],
    };
    const { container } = render(
      <FileTree
        nodes={[tree]}
        expandedPaths={new Set(['src'])}
        selectedFilePath={null}
        onToggleDirectory={vi.fn()}
        onSelectFile={vi.fn()}
        onEntryAction={vi.fn()}
        onDropEntry={onDropEntry}
      />
    );
    mockTreeTargetRects(container);

    const sourceRow = container.querySelector<HTMLElement>('[data-drag-sort-id="src/source.ts"]')!;
    const archiveTarget = container.querySelector<HTMLElement>(
      '[data-drag-sort-id="src/archive"] [data-drag-sort-target-element]'
    )!;
    fireEvent(sourceRow, pointer('pointerdown', 20, 100));
    fireEvent(window, pointer('pointermove', 20, 72));

    expect(archiveTarget).toHaveAttribute('data-drag-sort-target', 'true');
    expect(archiveTarget).toHaveAttribute('data-drag-sort-placement', 'inside');
    fireEvent(window, pointer('pointerup', 20, 72));

    await waitFor(() => expect(onDropEntry).toHaveBeenCalledWith(source, 'src/archive'));
    expect(onDropEntry).toHaveBeenCalledTimes(1);
  });

  it('shows project root as a drop target for nested files', async () => {
    const onDropEntry = vi.fn(() => Promise.resolve());
    const source: FileTreeNode = {
      name: 'source.ts',
      path: 'src/source.ts',
      isDirectory: false,
      size: 1,
      children: [],
    };
    const { container } = render(
      <FileTree
        nodes={[{ ...directory, children: [source] }]}
        expandedPaths={new Set(['src'])}
        selectedFilePath={null}
        onToggleDirectory={vi.fn()}
        onSelectFile={vi.fn()}
        onEntryAction={vi.fn()}
        onDropEntry={onDropEntry}
      />
    );
    mockTreeTargetRects(container);

    const sourceRow = container.querySelector<HTMLElement>('[data-drag-sort-id="src/source.ts"]')!;
    const rootTarget = container.querySelector<HTMLElement>(
      '.file-tree-root-drop-target[data-drag-sort-target-element]'
    )!;
    fireEvent(sourceRow, pointer('pointerdown', 20, 100));
    fireEvent(window, pointer('pointermove', 20, 12));

    expect(rootTarget).toHaveAttribute('data-drag-sort-target', 'true');
    expect(rootTarget).toHaveAttribute('data-drag-sort-placement', 'inside');
    fireEvent(window, pointer('pointerup', 20, 12));

    await waitFor(() => expect(onDropEntry).toHaveBeenCalledWith(source, ''));
    expect(onDropEntry).toHaveBeenCalledTimes(1);
  });
});
