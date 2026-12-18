import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectGridDrag } from './useProjectGridDrag';

const paths = ['/projects/alpha', '/projects/beta'];

function DragGrid({
  onOpen,
  onReorder,
  projectPaths: gridPaths = paths,
}: {
  onOpen?: () => void;
  onReorder?: (paths: string[]) => void;
  projectPaths?: string[];
}) {
  const {
    activePath,
    gridRef,
    orderedPaths,
    onGridClickCapture,
    onGridKeyDown,
    onGridLostPointerCapture,
    onGridPointerDown,
  } = useProjectGridDrag({
    projectPaths: gridPaths,
    canReorder: true,
    canDropIntoFolder: false,
    onReorderProjects: onReorder,
  });

  return (
    <>
      <div
        ref={gridRef}
        data-testid="grid"
        onPointerDown={onGridPointerDown}
        onLostPointerCapture={onGridLostPointerCapture}
        onClickCapture={onGridClickCapture}
        onKeyDown={onGridKeyDown}
      >
        {orderedPaths.map((path) => (
          <div
            key={path}
            data-project-grid-item="true"
            data-project-grid-key={path}
            data-project-grid-kind="project"
            data-project-grid-name={path.slice(path.lastIndexOf('/') + 1)}
            tabIndex={0}
            onClick={onOpen}
          >
            {path}
          </div>
        ))}
      </div>
      <output data-testid="active-path">{activePath}</output>
    </>
  );
}

function ListDragGrid() {
  const { activePath, gridRef, orderedPaths, onGridPointerDown } = useProjectGridDrag({
    projectPaths: paths,
    canReorder: true,
    canDropIntoFolder: false,
  });

  return (
    <div
      ref={gridRef}
      className="project-table"
      data-testid="grid"
      onPointerDown={onGridPointerDown}
    >
      {orderedPaths.map((path) => (
        <div
          key={path}
          className="project-table-row"
          data-project-grid-item="true"
          data-project-grid-key={path}
          data-project-grid-kind="project"
          data-project-grid-name={path.slice(path.lastIndexOf('/') + 1)}
          data-project-grid-dragging={activePath === path ? 'true' : undefined}
        >
          <label>
            <input type="checkbox" aria-label={`Select ${path}`} />
          </label>
          <span className="project-table-preview">Preview</span>
          <button type="button" className="project-table-open">
            {path}
          </button>
          <button type="button" className="project-table-menu">
            Menu
          </button>
        </div>
      ))}
    </div>
  );
}

function MixedDragGrid({
  folderIds = ['first', 'second'],
  projectPaths = [],
  manualOrder,
  onReorder,
  onMoveFolder,
}: {
  folderIds?: string[];
  projectPaths?: string[];
  manualOrder?: string[];
  onReorder?: (paths: string[]) => void;
  onMoveFolder?: (folderId: string, parentId: string | null) => Promise<void>;
}) {
  const { gridRef, orderedPaths, onGridPointerDown, onGridLostPointerCapture } = useProjectGridDrag(
    {
      projectPaths,
      folders: folderIds.map((id) => ({ id, name: id })),
      manualOrder,
      canReorder: true,
      canDropIntoFolder: false,
      onReorderProjects: onReorder,
      onMoveFolder,
    }
  );

  return (
    <div
      ref={gridRef}
      data-testid="grid"
      onPointerDown={onGridPointerDown}
      onLostPointerCapture={onGridLostPointerCapture}
    >
      {orderedPaths.map((key) => {
        const isFolder = key.startsWith('folder:');
        const id = isFolder ? key.slice('folder:'.length) : key;
        return (
          <div
            key={key}
            data-project-grid-item="true"
            data-project-grid-key={key}
            data-project-grid-kind={isFolder ? 'folder' : 'project'}
            data-project-grid-name={id}
            data-project-grid-folder={isFolder ? 'true' : undefined}
            data-project-grid-folder-id={isFolder ? id : undefined}
            data-project-grid-folder-name={isFolder ? id : undefined}
          >
            {id}
          </div>
        );
      })}
    </div>
  );
}

function rect(left: number, top: number, width = 100, height = 100): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function setRect(element: Element, left: number, top: number, width = 100, height = 100) {
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(rect(left, top, width, height));
}

function setGridRects(grid: HTMLElement, cards: NodeListOf<Element>) {
  setRect(grid, 0, 0, 400, 300);
  cards.forEach((card) => {
    vi.spyOn(card, 'getBoundingClientRect').mockImplementation(() => {
      const slot = [...grid.querySelectorAll('[data-project-grid-item]')].indexOf(card);
      return rect(slot * 120, 0);
    });
  });
}

function pointer(target: Element | Window, type: string, clientX = 10, clientY = 10) {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    pointerId: 7,
    pointerType: 'mouse',
    isPrimary: true,
    button: 0,
    clientX,
    clientY,
  });
  target.dispatchEvent(event);
}

let originalCaptureDescriptor: PropertyDescriptor | undefined;
let originalAnimationFrameDescriptor: PropertyDescriptor | undefined;
let originalCancelAnimationFrameDescriptor: PropertyDescriptor | undefined;
let setPointerCaptureMock: ReturnType<typeof vi.fn>;

describe('useProjectGridDrag pointer lifecycle', () => {
  beforeEach(() => {
    setPointerCaptureMock = vi.fn();
    originalCaptureDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'setPointerCapture'
    );
    originalAnimationFrameDescriptor = Object.getOwnPropertyDescriptor(
      window,
      'requestAnimationFrame'
    );
    originalCancelAnimationFrameDescriptor = Object.getOwnPropertyDescriptor(
      window,
      'cancelAnimationFrame'
    );
    Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
      configurable: true,
      value: setPointerCaptureMock,
    });
    Object.defineProperty(window, 'requestAnimationFrame', {
      configurable: true,
      value: (callback: FrameRequestCallback) =>
        window.setTimeout(() => callback(performance.now()), 16),
    });
    Object.defineProperty(window, 'cancelAnimationFrame', {
      configurable: true,
      value: (frame: number) => window.clearTimeout(frame),
    });
  });

  afterEach(() => {
    if (originalCaptureDescriptor) {
      Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', originalCaptureDescriptor);
    } else {
      delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture;
    }
    if (originalAnimationFrameDescriptor) {
      Object.defineProperty(window, 'requestAnimationFrame', originalAnimationFrameDescriptor);
    } else {
      delete (window as Partial<Window>).requestAnimationFrame;
    }
    if (originalCancelAnimationFrameDescriptor) {
      Object.defineProperty(window, 'cancelAnimationFrame', originalCancelAnimationFrameDescriptor);
    } else {
      delete (window as Partial<Window>).cancelAnimationFrame;
    }
    vi.useRealTimers();
  });

  function prepareGrid() {
    const view = render(<DragGrid />);
    const grid = screen.getByTestId('grid');
    const cards = grid.querySelectorAll('[data-project-grid-item]');
    setGridRects(grid, cards);
    return { ...view, grid, firstCard: cards[0] };
  }

  it('captures the pointer on the stable grid element', async () => {
    const { grid, firstCard } = prepareGrid();

    act(() => {
      pointer(firstCard, 'pointerdown');
      pointer(window, 'pointermove', 16, 10);
    });

    expect(setPointerCaptureMock.mock.contexts[0]).toBe(grid);
    expect(screen.getByTestId('active-path')).toHaveTextContent(paths[0]);

    await act(async () => {
      pointer(window, 'pointercancel');
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('active-path')).toBeEmptyDOMElement());
  });

  it('uses the whole list row as a ghost and permits dragging from its open button', () => {
    render(<ListDragGrid />);
    const grid = screen.getByTestId('grid');
    const rows = grid.querySelectorAll<HTMLElement>('[data-project-grid-item]');
    setRect(grid, 0, 0, 800, 120);
    setRect(rows[0], 0, 0, 800, 48);
    setRect(rows[1], 0, 48, 800, 48);

    act(() => {
      pointer(rows[0].querySelector('.project-table-open')!, 'pointerdown', 400, 24);
      pointer(window, 'pointermove', 406, 24);
    });

    expect(document.querySelector('.project-grid-drag-overlay > .project-table-row')).toBeTruthy();
    expect(rows[0]).toHaveAttribute('data-project-grid-dragging', 'true');

    act(() => pointer(window, 'pointercancel', 406, 24));
  });

  it('does not begin list dragging from a checkbox or menu button', () => {
    render(<ListDragGrid />);
    const grid = screen.getByTestId('grid');
    const firstRow = grid.querySelector<HTMLElement>('[data-project-grid-item]')!;
    setRect(grid, 0, 0, 800, 120);
    setRect(firstRow, 0, 0, 800, 48);

    act(() => {
      pointer(firstRow.querySelector('input')!, 'pointerdown', 8, 24);
      pointer(window, 'pointermove', 16, 24);
    });
    expect(document.querySelector('.project-grid-drag-overlay > .project-table-row')).toBeNull();

    act(() => {
      pointer(firstRow.querySelector('.project-table-menu')!, 'pointerdown', 780, 24);
      pointer(window, 'pointermove', 788, 24);
    });
    expect(document.querySelector('.project-grid-drag-overlay > .project-table-row')).toBeNull();
  });

  it('keeps the click suppressed through a long drag and expires after release', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onOpen = vi.fn();
    const view = render(<DragGrid onOpen={onOpen} />);
    const grid = screen.getByTestId('grid');
    const firstCard = grid.querySelector('[data-project-grid-item]')!;
    setRect(grid, 0, 0, 400, 300);
    setRect(firstCard, 0, 0);
    setRect(grid.querySelectorAll('[data-project-grid-item]')[1], 120, 0);

    act(() => {
      pointer(firstCard, 'pointerdown');
      pointer(window, 'pointermove', 16, 10);
      vi.advanceTimersByTime(900);
      pointer(window, 'pointerup', 16, 10);
      fireEvent.click(firstCard);
    });

    expect(onOpen).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(501);
    });
    fireEvent.click(firstCard);
    expect(onOpen).toHaveBeenCalledOnce();
    view.unmount();
  });

  it('projects pointer movement from the original slots after cards shift', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onReorder = vi.fn();
    const { container } = render(<DragGrid onReorder={onReorder} />);
    const grid = screen.getByTestId('grid');
    const cards = grid.querySelectorAll('[data-project-grid-item]');
    setGridRects(grid, cards);

    await act(async () => {
      pointer(cards[0], 'pointerdown', 10, 10);
      pointer(window, 'pointermove', 16, 10);
      pointer(window, 'pointermove', 150, 50);
      await vi.advanceTimersByTimeAsync(16);
    });

    const orderedPaths = () =>
      [...container.querySelectorAll('[data-project-grid-item]')].map((element) =>
        element.getAttribute('data-project-grid-key')
      );
    expect(orderedPaths()).toEqual([paths[1], paths[0]]);

    await act(async () => {
      pointer(window, 'pointermove', 150, 50);
      await vi.advanceTimersByTimeAsync(16);
    });
    expect(orderedPaths()).toEqual([paths[1], paths[0]]);

    await act(async () => {
      pointer(window, 'pointermove', 16, 10);
      await vi.advanceTimersByTimeAsync(16);
    });
    expect(orderedPaths()).toEqual(paths);

    await act(async () => {
      pointer(window, 'pointermove', 150, 50);
      await vi.advanceTimersByTimeAsync(16);
    });
    expect(orderedPaths()).toEqual([paths[1], paths[0]]);

    await act(async () => {
      pointer(window, 'pointerup', 150, 50);
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(onReorder).toHaveBeenCalledWith([paths[1], paths[0]]);
  });

  it('reorders folder-only and mixed grids using folder and project edges', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onReorder = vi.fn();
    const { rerender } = render(<MixedDragGrid onReorder={onReorder} />);
    const grid = screen.getByTestId('grid');
    setGridRects(grid, grid.querySelectorAll('[data-project-grid-item]'));

    await act(async () => {
      pointer(grid.querySelectorAll('[data-project-grid-item]')[0], 'pointerdown', 50, 50);
      pointer(window, 'pointermove', 56, 50);
      await vi.advanceTimersByTimeAsync(16);
      pointer(window, 'pointermove', 215, 50);
      await vi.advanceTimersByTimeAsync(16);
      pointer(window, 'pointerup', 215, 50);
      await vi.advanceTimersByTimeAsync(48);
    });

    expect(onReorder).toHaveBeenLastCalledWith(['folder:second', 'folder:first']);

    onReorder.mockClear();
    rerender(
      <MixedDragGrid
        folderIds={['first']}
        projectPaths={['/projects/alpha']}
        onReorder={onReorder}
      />
    );
    const mixedItems = grid.querySelectorAll('[data-project-grid-item]');
    setGridRects(grid, mixedItems);
    await act(async () => {
      pointer(mixedItems[0], 'pointerdown', 50, 50);
      pointer(window, 'pointermove', 56, 50);
      await vi.advanceTimersByTimeAsync(16);
      pointer(window, 'pointermove', 215, 50);
      await vi.advanceTimersByTimeAsync(16);
      pointer(window, 'pointerup', 215, 50);
      await vi.advanceTimersByTimeAsync(48);
    });

    expect(onReorder).toHaveBeenCalledWith(['/projects/alpha', 'folder:first']);
  });

  it('nests a folder through another folder center and ignores itself as a target', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onMoveFolder = vi.fn(async () => {});
    render(<MixedDragGrid onMoveFolder={onMoveFolder} />);
    const grid = screen.getByTestId('grid');
    const folders = grid.querySelectorAll('[data-project-grid-folder="true"]');
    setGridRects(grid, grid.querySelectorAll('[data-project-grid-item]'));

    await act(async () => {
      pointer(folders[0], 'pointerdown', 50, 50);
      pointer(window, 'pointermove', 56, 50);
      await vi.advanceTimersByTimeAsync(16);
      pointer(window, 'pointerup', 50, 50);
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(onMoveFolder).not.toHaveBeenCalled();

    await act(async () => {
      pointer(folders[0], 'pointerdown', 50, 50);
      pointer(window, 'pointermove', 56, 50);
      await vi.advanceTimersByTimeAsync(16);
      pointer(window, 'pointermove', 170, 50);
      await vi.advanceTimersByTimeAsync(16);
      pointer(window, 'pointerup', 170, 50);
      await vi.advanceTimersByTimeAsync(48);
    });
    expect(onMoveFolder).toHaveBeenCalledWith('first', 'second');
  });

  it.each(['Escape', 'blur'])('clears the active drag on %s', async (action) => {
    const { firstCard } = prepareGrid();
    act(() => {
      pointer(firstCard, 'pointerdown');
      pointer(window, 'pointermove', 16, 10);
    });
    expect(screen.getByTestId('active-path')).toHaveTextContent(paths[0]);

    await act(async () => {
      if (action === 'Escape') {
        fireEvent.keyDown(window, { key: 'Escape' });
      } else {
        const blur = new FocusEvent('blur');
        Object.defineProperty(blur, 'target', { value: window });
        window.dispatchEvent(blur);
      }
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByTestId('active-path')).toBeEmptyDOMElement());
  });

  it('does not commit a reorder after the grid scope changes during settlement', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onReorder = vi.fn();
    const view = render(<DragGrid onReorder={onReorder} />);
    const grid = screen.getByTestId('grid');
    setGridRects(grid, grid.querySelectorAll('[data-project-grid-item]'));

    act(() => {
      pointer(grid.querySelectorAll('[data-project-grid-item]')[0], 'pointerdown', 10, 10);
      pointer(window, 'pointermove', 16, 10);
      pointer(window, 'pointermove', 150, 10);
      pointer(window, 'pointerup', 150, 10);
    });

    view.rerender(<DragGrid projectPaths={['/projects/other']} onReorder={onReorder} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(64);
    });

    expect(onReorder).not.toHaveBeenCalled();
    expect(screen.getByTestId('active-path')).toBeEmptyDOMElement();
  });

  it('keeps a released folder drop alive when its callback refreshes the item list', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let finishDrop: (() => void) | undefined;
    function DropGrid({ projectPaths = paths }: { projectPaths?: string[] }) {
      const { activePath, gridRef, orderedPaths, onGridPointerDown } = useProjectGridDrag({
        projectPaths,
        folders: [{ id: 'destination', name: 'Destination' }],
        canReorder: true,
        canDropIntoFolder: true,
        onDropProjectIntoFolder: async () => {
          await new Promise<void>((resolve) => {
            finishDrop = resolve;
          });
        },
      });
      return (
        <div ref={gridRef} data-testid="grid" onPointerDown={onGridPointerDown}>
          {orderedPaths.map((key) => {
            const folder = key === 'folder:destination';
            return (
              <div
                key={key}
                data-project-grid-item="true"
                data-project-grid-key={key}
                data-project-grid-kind={folder ? 'folder' : 'project'}
                data-project-grid-name={key}
                data-project-grid-folder={folder ? 'true' : undefined}
                data-project-grid-folder-id={folder ? 'destination' : undefined}
                data-project-grid-folder-name={folder ? 'Destination' : undefined}
              />
            );
          })}
          <output data-testid="active-path">{activePath}</output>
        </div>
      );
    }

    const view = render(<DropGrid />);
    const grid = screen.getByTestId('grid');
    const items = grid.querySelectorAll('[data-project-grid-item]');
    setGridRects(grid, items);
    const source = grid.querySelector('[data-project-grid-key="/projects/alpha"]')!;
    setRect(source, 120, 0);

    await act(async () => {
      pointer(source, 'pointerdown', 130, 50);
      pointer(window, 'pointermove', 136, 50);
      await vi.advanceTimersByTimeAsync(16);
      pointer(window, 'pointermove', 50, 50);
      await vi.advanceTimersByTimeAsync(16);
      pointer(window, 'pointerup', 50, 50);
      await Promise.resolve();
    });

    expect(screen.getByTestId('active-path')).toHaveTextContent('/projects/alpha');
    view.rerender(<DropGrid projectPaths={['/root/one', '/root/two']} />);
    act(() => finishDrop?.());
    await act(async () => vi.runOnlyPendingTimersAsync());
    expect(screen.getByTestId('active-path')).toBeEmptyDOMElement();
    expect(
      [...screen.getByTestId('grid').querySelectorAll('[data-project-grid-item]')].map((item) =>
        item.getAttribute('data-project-grid-key')
      )
    ).toEqual(['folder:destination', '/root/one', '/root/two']);
  });

  it('does not commit through a new scope callback when item data is unchanged', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sourceScopeReorder = vi.fn();
    const nextScopeReorder = vi.fn();
    const view = render(<DragGrid onReorder={sourceScopeReorder} />);
    const grid = screen.getByTestId('grid');
    setGridRects(grid, grid.querySelectorAll('[data-project-grid-item]'));

    act(() => {
      pointer(grid.querySelectorAll('[data-project-grid-item]')[0], 'pointerdown', 10, 10);
      pointer(window, 'pointermove', 16, 10);
      pointer(window, 'pointermove', 150, 10);
      pointer(window, 'pointerup', 150, 10);
    });

    view.rerender(<DragGrid onReorder={nextScopeReorder} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(64);
    });

    expect(sourceScopeReorder).not.toHaveBeenCalled();
    expect(nextScopeReorder).not.toHaveBeenCalled();
  });

  it('detaches drop listeners on Escape while preserving click suppression', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onOpen = vi.fn();
    const onReorder = vi.fn();
    const view = render(<DragGrid onOpen={onOpen} onReorder={onReorder} />);
    const grid = screen.getByTestId('grid');
    const firstCard = grid.querySelector('[data-project-grid-item]')!;
    setGridRects(grid, grid.querySelectorAll('[data-project-grid-item]'));

    act(() => {
      pointer(firstCard, 'pointerdown', 10, 10);
      pointer(window, 'pointermove', 16, 10);
      pointer(window, 'pointermove', 150, 10);
      fireEvent.keyDown(window, { key: 'Escape' });
      pointer(window, 'pointerup', 150, 10);
      fireEvent.click(firstCard);
    });

    expect(onReorder).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    view.unmount();
  });
});

describe('useProjectGridDrag keyboard sorting', () => {
  it('still supports Space, arrow keys, and Enter to reorder', () => {
    const onReorder = vi.fn();
    const { container } = render(<DragGrid onReorder={onReorder} />);
    const firstCard = container.querySelector('[data-project-grid-item]')!;

    fireEvent.keyDown(firstCard, { key: ' ' });
    fireEvent.keyDown(firstCard, { key: 'ArrowRight' });
    fireEvent.keyDown(firstCard, { key: 'Enter' });

    expect(onReorder).toHaveBeenCalledWith([paths[1], paths[0]]);
  });

  it('cancels with Escape after focus moves to an item child', () => {
    function KeyboardGrid() {
      const { activePath, gridRef, orderedPaths, onGridKeyDown } = useProjectGridDrag({
        projectPaths: paths,
        canReorder: true,
        canDropIntoFolder: false,
      });
      return (
        <div ref={gridRef} onKeyDown={onGridKeyDown}>
          {orderedPaths.map((path) => (
            <div
              key={path}
              data-project-grid-item="true"
              data-project-grid-key={path}
              data-project-grid-name={path}
              tabIndex={0}
            >
              <button type="button">Open</button>
            </div>
          ))}
          <output data-testid="active-path">{activePath}</output>
        </div>
      );
    }

    const { container } = render(<KeyboardGrid />);
    const items = container.querySelectorAll<HTMLElement>('[data-project-grid-item]');
    fireEvent.keyDown(items[0], { key: ' ' });
    expect(screen.getByTestId('active-path')).toHaveTextContent(paths[0]);

    fireEvent.keyDown(items[0].querySelector('button')!, { key: 'Escape' });

    expect(screen.getByTestId('active-path')).toBeEmptyDOMElement();
    fireEvent.keyDown(items[1], { key: ' ' });
    expect(screen.getByTestId('active-path')).toHaveTextContent(paths[1]);
  });
});
