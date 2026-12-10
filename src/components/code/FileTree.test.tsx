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
    '-1': 240,
    src: 30,
    'src/archive': 60,
    'src/source.ts': 90,
    docs: 180,
    destination: 180,
    'package.json': 150,
  };
  let rootBoundaryIndex = 0;
  for (const item of container.querySelectorAll<HTMLElement>('[data-drag-sort-item]')) {
    const id = item.getAttribute('data-drag-sort-id') ?? '';
    const isBoundary = item.classList.contains('file-tree-insertion-anchor');
    const parentEntry = item.parentElement?.parentElement?.getAttribute('data-drag-sort-id');
    const top = isBoundary
      ? parentEntry
        ? 80
        : rootBoundaryIndex++ === 0
          ? 20
          : 150
      : (positions[id] ?? 270);
    const target = item.querySelector<HTMLElement>('[data-drag-sort-target-element]');
    if (!target) continue;
    vi.spyOn(target, 'getBoundingClientRect').mockImplementation(() => {
      const expandedBoundary =
        isBoundary &&
        (item.classList.contains('is-target') || target.classList.contains('is-target'));
      const targetTop = expandedBoundary ? top - 2 : top;
      const height = isBoundary ? (expandedBoundary ? 26 : 4) : 24;
      return {
        left: 0,
        top: targetTop,
        right: 200,
        bottom: targetTop + height,
        width: 200,
        height,
      } as DOMRect;
    });
  }
}

describe('FileTree', () => {
  it('keeps an insertion boundary ID tied to its entry when filtered siblings change', () => {
    const first: FileTreeNode = {
      name: 'first.ts',
      path: 'src/first.ts',
      isDirectory: false,
      size: 1,
      children: [],
    };
    const second: FileTreeNode = {
      name: 'second.ts',
      path: 'src/second.ts',
      isDirectory: false,
      size: 1,
      children: [],
    };
    const props = {
      expandedPaths: new Set(['src']),
      selectedFilePath: null,
      onToggleDirectory: vi.fn(),
      onSelectFile: vi.fn(),
      onEntryAction: vi.fn(),
      onDropEntry: vi.fn(() => Promise.resolve()),
    };
    const { container, rerender } = render(
      <FileTree {...props} nodes={[{ ...directory, children: [first, second] }]} />
    );
    const boundaryId = container
      .querySelector<HTMLElement>('[data-file-boundary-path="src/second.ts"]')
      ?.getAttribute('data-drag-sort-id');

    rerender(<FileTree {...props} nodes={[{ ...directory, children: [second] }]} />);

    expect(
      container
        .querySelector<HTMLElement>('[data-file-boundary-path="src/second.ts"]')
        ?.getAttribute('data-drag-sort-id')
    ).toBe(boundaryId);
  });

  it('uses Enter to drop an active keyboard drag and opens files when idle', async () => {
    const onDropEntry = vi.fn(() => Promise.resolve());
    const source: FileTreeNode = {
      name: 'source.ts',
      path: 'source.ts',
      isDirectory: false,
      size: 1,
      children: [],
    };
    const destination: FileTreeNode = {
      name: 'destination',
      path: 'destination',
      isDirectory: true,
      size: 0,
      children: [],
    };
    const onSelectFile = vi.fn();
    render(
      <FileTree
        nodes={[source, destination]}
        expandedPaths={new Set()}
        selectedFilePath={null}
        onToggleDirectory={vi.fn()}
        onSelectFile={onSelectFile}
        onEntryAction={vi.fn()}
        onDropEntry={onDropEntry}
      />
    );
    const sourceRow = screen.getByRole('treeitem', { name: 'source.ts' });
    fireEvent.keyDown(sourceRow, { key: ' ' });
    fireEvent.keyDown(sourceRow, { key: 'ArrowDown' });
    expect(
      screen
        .getByRole('treeitem', { name: 'destination' })
        .querySelector('[data-files-drop-placement]')
    ).toHaveAttribute('data-files-drop-placement', 'inside');
    fireEvent.keyDown(sourceRow, { key: 'Enter' });

    await waitFor(() => expect(onDropEntry).toHaveBeenCalledWith(source, 'destination'));
    fireEvent.keyDown(sourceRow, { key: 'Enter' });
    expect(onSelectFile).toHaveBeenCalledWith('source.ts');
  });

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
    expect(fileRow).not.toHaveAttribute('title');
    expect(fileRow.querySelector('.file-tree-item')).not.toHaveAttribute('title');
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
    fireEvent(window, pointer('pointermove', 20, 110));

    expect(sourceRow).toHaveAttribute('data-drag-sort-collapse-when-dragging', 'true');
    expect(sourceRow).toHaveAttribute('data-drag-sort-dragging', 'true');

    const dragPreview = document.querySelector<HTMLElement>('[data-drag-sort-overlay="true"]');
    expect(dragPreview).toHaveTextContent('source.ts');
    expect(dragPreview?.style.getPropertyValue('--drag-sort-overlay-y')).toBe('10px');

    fireEvent(window, pointer('pointermove', 20, 120));
    expect(dragPreview?.style.getPropertyValue('--drag-sort-overlay-y')).toBe('20px');

    fireEvent(window, pointer('pointermove', 20, 72));

    expect(archiveTarget).toHaveAttribute('data-drag-sort-target', 'true');
    expect(archiveTarget).toHaveAttribute('data-drag-sort-placement', 'inside');
    expect(archiveTarget.closest('[data-drag-sort-id="src/archive"]')).toHaveStyle({
      '--drag-sort-transform': 'translate3d(0px, 0px, 0)',
    });
    expect(document.querySelector('.drag-sort__placeholder')).not.toBeInTheDocument();
    fireEvent(window, pointer('pointerup', 20, 72));

    await waitFor(() => expect(onDropEntry).toHaveBeenCalledWith(source, 'src/archive'));
    expect(onDropEntry).toHaveBeenCalledTimes(1);
  });

  it('shows one project-root drop line across the trailing blank area', async () => {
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
    vi.spyOn(rootTarget, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 150,
      right: 200,
      bottom: 420,
      width: 200,
      height: 270,
    } as DOMRect);
    expect(container).not.toHaveTextContent('Project root');
    fireEvent(sourceRow, pointer('pointerdown', 20, 100));
    // The pointer is well below the last file, in the blank part of the list.
    fireEvent(window, pointer('pointermove', 20, 390));

    expect(rootTarget).toHaveAttribute('data-drag-sort-target', 'true');
    expect(rootTarget).toHaveAttribute('data-drag-sort-placement', 'inside');
    expect(container.querySelectorAll('[data-files-drop-placement]')).toHaveLength(1);
    expect(document.querySelector('.drag-sort__placeholder')).not.toBeInTheDocument();
    fireEvent(window, pointer('pointerup', 20, 390));

    await waitFor(() => expect(onDropEntry).toHaveBeenCalledWith(source, ''));
    expect(onDropEntry).toHaveBeenCalledTimes(1);
  });

  it('accepts a nested item over a top-level file row as a root drop', async () => {
    const onDropEntry = vi.fn(() => Promise.resolve());
    const rootFile: FileTreeNode = {
      name: 'package.json',
      path: 'package.json',
      isDirectory: false,
      size: 10,
      children: [],
    };
    const { container } = render(
      <FileTree
        nodes={[directory, rootFile]}
        expandedPaths={new Set(['src'])}
        selectedFilePath={null}
        onToggleDirectory={vi.fn()}
        onSelectFile={vi.fn()}
        onEntryAction={vi.fn()}
        onDropEntry={onDropEntry}
      />
    );
    mockTreeTargetRects(container);

    const sourceRow = container.querySelector<HTMLElement>('[data-drag-sort-id="src/App.tsx"]')!;
    const rootFileTarget = container.querySelector<HTMLElement>(
      '[data-drag-sort-id="package.json"] [data-drag-sort-target-element]'
    )!;
    fireEvent(sourceRow, pointer('pointerdown', 20, 270));
    fireEvent(window, pointer('pointermove', 20, 280));
    fireEvent(window, pointer('pointermove', 20, 155));

    expect(rootFileTarget).toHaveAttribute('data-drag-sort-target', 'true');
    expect(rootFileTarget).toHaveAttribute('data-drag-sort-placement', 'before');
    expect(rootFileTarget).toHaveAttribute('data-files-drop-placement', 'before');
    expect(container.querySelectorAll('[data-files-drop-placement]')).toHaveLength(1);
    expect(container.querySelector('[data-root-file-target]')).not.toBeInTheDocument();

    fireEvent(window, pointer('pointermove', 20, 170));
    expect(rootFileTarget).toHaveAttribute('data-drag-sort-placement', 'after');
    expect(rootFileTarget).toHaveAttribute('data-files-drop-placement', 'after');
    expect(container.querySelectorAll('[data-files-drop-placement]')).toHaveLength(1);

    fireEvent(window, pointer('pointerup', 20, 170));
    await waitFor(() => expect(onDropEntry).toHaveBeenCalledWith(directory.children[0], ''));
    expect(onDropEntry).toHaveBeenCalledTimes(1);
  });

  it('opens one insertion slot between items inside an expanded folder', async () => {
    const onDropEntry = vi.fn(() => Promise.resolve());
    const first: FileTreeNode = {
      name: 'first.ts',
      path: 'src/first.ts',
      isDirectory: false,
      size: 1,
      children: [],
    };
    const second: FileTreeNode = {
      name: 'second.ts',
      path: 'src/second.ts',
      isDirectory: false,
      size: 1,
      children: [],
    };
    const source: FileTreeNode = {
      name: 'source.ts',
      path: 'source.ts',
      isDirectory: false,
      size: 1,
      children: [],
    };
    const { container } = render(
      <FileTree
        nodes={[{ ...directory, children: [first, second] }, source]}
        expandedPaths={new Set(['src'])}
        selectedFilePath={null}
        onToggleDirectory={vi.fn()}
        onSelectFile={vi.fn()}
        onEntryAction={vi.fn()}
        onDropEntry={onDropEntry}
      />
    );
    mockTreeTargetRects(container);

    const sourceRow = container.querySelector<HTMLElement>('[data-drag-sort-id="source.ts"]')!;
    const secondRow = container.querySelector<HTMLElement>('[data-drag-sort-id="src/second.ts"]')!;
    const boundary = Array.from(
      container.querySelectorAll<HTMLElement>('.file-tree-insertion-anchor')
    ).find((item) => item.getAttribute('data-file-boundary-path') === 'src/second.ts')!;
    const target = boundary.querySelector<HTMLElement>('[data-drag-sort-target-element]')!;
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 78,
      right: 200,
      bottom: 110,
      width: 200,
      height: 32,
    } as DOMRect);

    expect(boundary.previousElementSibling).toHaveAttribute('data-drag-sort-id', 'src/first.ts');
    expect(boundary.nextElementSibling).toBe(secondRow);
    fireEvent(sourceRow, pointer('pointerdown', 20, 190));
    fireEvent(window, pointer('pointermove', 20, 95));

    expect(boundary).toHaveClass('is-target');
    expect(container.querySelectorAll('[data-files-drop-placement]')).toHaveLength(1);
    expect(document.querySelector('.drag-sort__placeholder')).not.toBeInTheDocument();
    fireEvent(window, pointer('pointerup', 20, 95));

    await waitFor(() => expect(onDropEntry).toHaveBeenCalledWith(source, 'src'));
    expect(onDropEntry).toHaveBeenCalledTimes(1);
  });

  it('shows a single insertion line over a sibling file in the source list without reordering', async () => {
    const onDropEntry = vi.fn(() => Promise.resolve());
    const first: FileTreeNode = {
      name: 'first.ts',
      path: 'src/first.ts',
      isDirectory: false,
      size: 1,
      children: [],
    };
    const source: FileTreeNode = {
      name: 'source.ts',
      path: 'src/source.ts',
      isDirectory: false,
      size: 1,
      children: [],
    };
    const { container } = render(
      <FileTree
        nodes={[{ ...directory, children: [first, source] }]}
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
    const firstTarget = container.querySelector<HTMLElement>(
      '[data-drag-sort-id="src/first.ts"] [data-drag-sort-target-element]'
    )!;
    vi.spyOn(firstTarget, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 78,
      right: 200,
      bottom: 102,
      width: 200,
      height: 24,
    } as DOMRect);

    fireEvent(sourceRow, pointer('pointerdown', 20, 282));
    fireEvent(window, pointer('pointermove', 20, 90));

    expect(firstTarget).toHaveAttribute('data-drag-sort-target', 'true');
    expect(firstTarget).toHaveAttribute('data-drag-sort-placement', 'after');
    expect(firstTarget).toHaveAttribute('data-files-drop-placement', 'after');
    expect(container.querySelectorAll('[data-files-drop-placement]')).toHaveLength(1);

    fireEvent(window, pointer('pointerup', 20, 90));
    await waitFor(() => expect(onDropEntry).not.toHaveBeenCalled());
  });

  it('renders one live Files drop indicator as the target changes', async () => {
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
    const destination: FileTreeNode = {
      name: 'destination',
      path: 'destination',
      isDirectory: true,
      size: 0,
      children: [],
    };
    const { container } = render(
      <FileTree
        nodes={[{ ...directory, children: [archive, source] }, destination]}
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
    const indicators = () => container.querySelectorAll<HTMLElement>('[data-files-drop-placement]');
    const expectOneIndicator = (id: string) => {
      expect(indicators()).toHaveLength(1);
      const target = indicators()[0].closest('[data-drag-sort-item]');
      if (id.startsWith('boundary:')) {
        expect(target).toHaveAttribute('data-file-boundary-path', id.slice('boundary:'.length));
      } else {
        expect(target).toHaveAttribute('data-drag-sort-id', id);
      }
    };

    fireEvent(sourceRow, pointer('pointerdown', 20, 100));
    fireEvent(window, pointer('pointermove', 20, 110));

    fireEvent(window, pointer('pointermove', 20, 72));
    expectOneIndicator('src/archive');

    fireEvent(window, pointer('pointermove', 20, 42));
    expectOneIndicator('src');

    fireEvent(window, pointer('pointermove', 20, 400));
    expect(indicators()).toHaveLength(0);

    fireEvent(window, pointer('pointermove', 20, 151));
    expectOneIndicator('boundary:destination');

    fireEvent(window, pointer('pointermove', 20, 192));
    expectOneIndicator('destination');
    fireEvent(window, pointer('pointerup', 20, 192));

    await waitFor(() => expect(onDropEntry).toHaveBeenCalledWith(source, 'destination'));
    expect(onDropEntry).toHaveBeenCalledTimes(1);
  });

  it('highlights the current parent folder and treats dropping there as a no-op', async () => {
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
    fireEvent(sourceRow, pointer('pointerdown', 20, 100));
    fireEvent(window, pointer('pointermove', 20, 42));

    const indicators = container.querySelectorAll<HTMLElement>('[data-files-drop-placement]');
    expect(indicators).toHaveLength(1);
    expect(indicators[0].closest('[data-drag-sort-id]')).toHaveAttribute(
      'data-drag-sort-id',
      'src'
    );

    fireEvent(window, pointer('pointerup', 20, 42));
    await waitFor(() => expect(onDropEntry).not.toHaveBeenCalled());
  });
});
