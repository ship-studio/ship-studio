import { render, screen, act, fireEvent } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { useEffect, useState } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceDock } from './WorkspaceDock';
import { WorkspaceLayoutMenu } from './WorkspaceLayoutMenu';
import { DockablePanel } from '../primitives/DockablePanel';
import {
  PanelDockProvider,
  usePanelDockBinding,
  usePanelDock,
} from '../../contexts/PanelDockContext';
import {
  findPanelPlacement,
  LAYOUT_PRESETS,
  type LinkedPanelId,
  type PanelId,
} from '../../lib/workspaceLayout';
import { readProjectLayout } from '../../lib/workspaceLayoutStore';

const dockStyles = readFileSync(resolve('src/styles/features/workspace/dock.css'), 'utf8');

const PROJECT = '/Users/dev/ShipStudio/site';
const resizeObserverInstances: ResizeObserverMock[] = [];

class ResizeObserverMock {
  readonly observed: Element[] = [];
  constructor(private readonly callback: ResizeObserverCallback) {
    resizeObserverInstances.push(this);
  }

  observe = vi.fn((element: Element) => {
    this.observed.push(element);
  });

  disconnect = vi.fn();

  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

function TestPanel({
  panel,
  visible = true,
  defaultWidth,
  onLinkedClose,
}: {
  panel: PanelId;
  visible?: boolean;
  defaultWidth?: number;
  onLinkedClose?: () => void;
}) {
  const dock = usePanelDockBinding(panel);
  const { layout } = usePanelDock();
  const docked = !layout.floating.includes(panel);
  const [state, setState] = useState(0);
  useEffect(() => {
    dock?.setDefaultWidth(defaultWidth);
  }, [defaultWidth, dock]);
  return (
    <DockablePanel
      dock={dock}
      docked={docked}
      visible={visible}
      onLinkedClose={onLinkedClose}
      ariaLabel={`${panel} panel`}
      positionKey={`${panel}.pos`}
      sizeKey={`${panel}.size`}
      floatingSize={{ width: 300, height: 400 }}
      initialPosition={() => ({ left: 40, top: 40 })}
    >
      <div>
        <header data-dockable-drag-handle data-testid={`${panel}-header`}>
          {panel}
        </header>
        <span data-testid={`${panel}-open-state`}>{visible ? 'open' : 'closed'}</span>
        <button
          type="button"
          data-testid={`${panel}-state-button`}
          onClick={() => setState((count) => count + 1)}
        >
          State {state}
        </button>
      </div>
    </DockablePanel>
  );
}

function v2Layout(columns: unknown[], floating: PanelId[] = []) {
  const known = new Set<PanelId>();
  for (const column of columns) {
    if (!column || typeof column !== 'object' || !('panels' in column)) continue;
    for (const placement of (column as { panels?: unknown[] }).panels ?? []) {
      if (placement && typeof placement === 'object' && 'panel' in placement) {
        known.add((placement as { panel: PanelId }).panel);
      }
    }
  }
  const missing = (
    ['agent', 'navigator', 'variables', 'editor', 'team', 'assets', 'files'] as PanelId[]
  ).filter((panel) => !known.has(panel));
  return {
    version: 2,
    columns: [
      ...columns,
      ...missing.map((panel) => ({ kind: 'panels', panels: [{ panel, weight: 1 }] })),
    ],
    floating,
  };
}

function railTree(panels: PanelId[], focusMode: boolean) {
  return (
    <PanelDockProvider projectPath={PROJECT} focusMode={focusMode}>
      <WorkspaceDock focusMode={focusMode} preview={<div data-testid="preview" />}>
        {panels.map((panel) => (
          <TestPanel key={panel} panel={panel} />
        ))}
      </WorkspaceDock>
    </PanelDockProvider>
  );
}

function renderRail(panels: PanelId[], layout: unknown, focusMode = false) {
  localStorage.setItem(`shipstudio.layout.project:${PROJECT}`, JSON.stringify(layout));
  return render(railTree(panels, focusMode));
}

function dragHeader(panel: PanelId, to: { x: number; y: number }) {
  const header = screen.getByTestId(`${panel}-header`);
  act(() => {
    header.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, clientX: 10, clientY: 200 })
    );
  });
  act(() => {
    header.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: to.x, clientY: to.y })
    );
  });
  act(() => {
    header.dispatchEvent(
      new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: to.x, clientY: to.y })
    );
  });
}

function ApplyLayout({ layout }: { layout: unknown }) {
  const { setLayout } = usePanelDock();
  useEffect(() => {
    setLayout(layout as Parameters<typeof setLayout>[0]);
  }, [layout, setLayout]);
  return null;
}

function LinkedPanelControls({
  onMountEditor,
  onOpenPanel,
  onToggleFocus,
}: {
  onMountEditor: () => void;
  onOpenPanel: (panel: LinkedPanelId) => void;
  onToggleFocus: () => void;
}) {
  const dock = usePanelDock();
  return (
    <>
      <button type="button" onClick={() => dock.setSinglePanelModeEnabled(true)}>
        Link panels
      </button>
      <button type="button" onClick={() => onOpenPanel('agent')}>
        Select Agent
      </button>
      <button type="button" onClick={() => onOpenPanel('variables')}>
        Select Variables
      </button>
      <button type="button" onClick={() => onOpenPanel('navigator')}>
        Select Elements
      </button>
      <button type="button" onClick={() => onOpenPanel('team')}>
        Select Team
      </button>
      <button
        type="button"
        onClick={() => dock.setDocked('team', dock.layout.floating.includes('team'))}
      >
        Toggle Team pin
      </button>
      <button type="button" onClick={onMountEditor}>
        Open Editor
      </button>
      <button type="button" onClick={() => dock.setSinglePanelModeEnabled(false)}>
        Unlink panels
      </button>
      <button type="button" onClick={onToggleFocus}>
        Toggle Focus
      </button>
    </>
  );
}

function linkedRailTree() {
  return <LinkedPanelRoot />;
}

function LinkedPanelRoot() {
  const [focusMode, setFocusMode] = useState(false);
  return (
    <PanelDockProvider projectPath={PROJECT} focusMode={focusMode}>
      <LinkedPanelWorkspace
        focusMode={focusMode}
        onToggleFocus={() => setFocusMode((active) => !active)}
      />
    </PanelDockProvider>
  );
}

function LinkedPanelWorkspace({
  focusMode,
  onToggleFocus,
}: {
  focusMode: boolean;
  onToggleFocus: () => void;
}) {
  const dock = usePanelDock();
  const [editorMounted, setEditorMounted] = useState(false);
  const [openPanels, setOpenPanels] = useState<Record<PanelId, boolean>>({
    agent: true,
    navigator: true,
    pages: false,
    variables: true,
    add: false,
    editor: false,
    team: true,
    assets: false,
    files: false,
  });
  const closePanel = (panel: PanelId) =>
    setOpenPanels((current) => ({ ...current, [panel]: false }));
  const openPanel = (panel: LinkedPanelId) => {
    dock.setActivePanel(panel);
    setOpenPanels((current) => ({ ...current, [panel]: true }));
  };
  const openEditor = () => {
    setEditorMounted(true);
  };
  return (
    <>
      <LinkedPanelControls
        onMountEditor={openEditor}
        onOpenPanel={openPanel}
        onToggleFocus={onToggleFocus}
      />
      <WorkspaceLayoutMenu />
      <WorkspaceDock focusMode={focusMode} preview={<div data-testid="preview" />}>
        {(['agent', 'navigator', 'team'] as PanelId[]).map((panel) => (
          <TestPanel
            key={panel}
            panel={panel}
            visible={openPanels[panel]}
            onLinkedClose={() => closePanel(panel)}
          />
        ))}
        <ClosableTestPanel
          panel="variables"
          visible={openPanels.variables}
          onClose={() => closePanel('variables')}
          onOpen={() => openPanel('variables')}
        />
        {editorMounted && (
          <TestPanel panel="editor" onLinkedClose={() => setEditorMounted(false)} />
        )}
      </WorkspaceDock>
    </>
  );
}

function ClosableTestPanel({
  panel,
  visible,
  onClose,
  onOpen,
}: {
  panel: PanelId;
  visible: boolean;
  onClose: () => void;
  onOpen: () => void;
}) {
  return (
    <>
      <TestPanel panel={panel} visible={visible} onLinkedClose={onClose} />
      <button type="button" onClick={onClose}>
        Close {panel}
      </button>
      <button type="button" onClick={onOpen}>
        Open {panel}
      </button>
    </>
  );
}

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  constructor(type: string, init: MouseEventInit & { pointerId?: number } = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

beforeAll(() => {
  vi.stubGlobal('PointerEvent', TestPointerEvent);
  vi.stubGlobal('ResizeObserver', ResizeObserverMock);
});

beforeEach(() => {
  localStorage.clear();
  resizeObserverInstances.length = 0;
  vi.restoreAllMocks();
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const element = this as HTMLElement;
    const item = element.dataset.railPanel ?? element.dataset.preview;
    const rects: Record<string, [number, number, number, number]> = {
      agent: [0, 300, 100, 450],
      navigator: [0, 300, 450, 800],
      editor: [900, 1200, 100, 800],
      true: [300, 900, 100, 800],
    };
    const [initialLeft, initialRight, top, bottom] = rects[item ?? ''] ?? [0, 1200, 100, 800];
    let left = initialLeft;
    let right = initialRight;
    if (element.classList.contains('workspace-dock__column')) {
      const width = Number.parseFloat(element.style.width);
      if (width > 0) right = left + width;
    } else if (element.classList.contains('dockable-panel__surface--floating')) {
      const width = Number.parseFloat(element.style.width);
      const position = Number.parseFloat(element.style.left);
      if (width > 0) {
        left = Number.isFinite(position) ? position : left;
        right = left + width;
      }
    }
    return {
      left,
      right,
      top,
      bottom,
      width: right - left,
      height: bottom - top,
      x: left,
      y: top,
      toJSON: () => ({}),
    } as DOMRect;
  });
});

describe('stacked rendering', () => {
  it('renders multiple panels in one column with one horizontal divider', async () => {
    renderRail(
      ['agent', 'navigator', 'editor'],
      v2Layout([
        {
          kind: 'panels',
          panels: [
            { panel: 'agent', weight: 0.5 },
            { panel: 'navigator', weight: 0.5 },
          ],
        },
        { kind: 'preview' },
        { kind: 'panels', panels: [{ panel: 'editor', weight: 1 }] },
      ])
    );
    await act(async () => Promise.resolve());
    const columns = document.querySelectorAll('.workspace-dock__column');
    expect(columns).toHaveLength(2);
    expect(columns[0].querySelectorAll('[data-rail-panel]')).toHaveLength(2);
    expect(columns[0].querySelectorAll('[aria-orientation="horizontal"]')).toHaveLength(1);
  });

  it('supports three-panel stacks with two shared dividers', async () => {
    renderRail(
      ['agent', 'navigator', 'variables'],
      v2Layout([
        {
          kind: 'panels',
          panels: [
            { panel: 'agent', weight: 1 / 3 },
            { panel: 'navigator', weight: 1 / 3 },
            { panel: 'variables', weight: 1 / 3 },
          ],
        },
        { kind: 'preview' },
      ])
    );
    await act(async () => Promise.resolve());
    expect(document.querySelectorAll('.workspace-dock__slot')).toHaveLength(3);
    expect(document.querySelectorAll('[aria-orientation="horizontal"]')).toHaveLength(2);
  });

  it('starts a stack at the widest member default width', async () => {
    renderRail(
      ['navigator', 'team'],
      v2Layout([
        {
          kind: 'panels',
          panels: [
            { panel: 'navigator', weight: 0.5 },
            { panel: 'team', weight: 0.5 },
          ],
        },
        { kind: 'preview' },
      ])
    );
    await act(async () => Promise.resolve());
    const column = document.querySelector<HTMLElement>(
      '.workspace-dock__column[data-column-index="0"]'
    );
    expect(column?.style.width).toBe('420px');
  });

  it('honors a dynamic panel width preference when no column width was committed', async () => {
    localStorage.setItem(
      `shipstudio.layout.project:${PROJECT}`,
      JSON.stringify(
        v2Layout([
          { kind: 'panels', panels: [{ panel: 'navigator', weight: 1 }] },
          { kind: 'preview' },
        ])
      )
    );
    render(
      <PanelDockProvider projectPath={PROJECT}>
        <WorkspaceDock preview={<div data-testid="preview" />}>
          <TestPanel panel="navigator" defaultWidth={460} />
        </WorkspaceDock>
      </PanelDockProvider>
    );
    await act(async () => Promise.resolve());
    const column = document.querySelector<HTMLElement>(
      '.workspace-dock__column[data-column-index="0"]'
    );
    expect(column?.style.width).toBe('460px');
  });

  it('omits floating and closed members without changing source structure', async () => {
    renderRail(
      ['agent', 'navigator'],
      v2Layout(
        [
          {
            kind: 'panels',
            panels: [
              { panel: 'agent', weight: 0.5 },
              { panel: 'navigator', weight: 0.5 },
            ],
          },
          { kind: 'preview' },
        ],
        ['navigator']
      )
    );
    await act(async () => Promise.resolve());
    expect(document.querySelectorAll('[data-rail-panel]')).toHaveLength(1);
    expect(document.querySelector('.workspace-dock__column')).not.toBeNull();
  });

  it('fills a column when a stacked panel floats without changing its saved weight', async () => {
    renderRail(
      ['agent', 'navigator'],
      v2Layout(
        [
          {
            kind: 'panels',
            panels: [
              { panel: 'agent', weight: 0.25 },
              { panel: 'navigator', weight: 0.75 },
            ],
          },
          { kind: 'preview' },
        ],
        ['agent']
      )
    );
    await act(async () => Promise.resolve());

    const slot = document.querySelector<HTMLElement>('[data-rail-panel="navigator"]');
    expect(slot?.style.flex).toBe('1 1 0px');
    expect(readProjectLayout(PROJECT).columns[0]).toMatchObject({
      panels: [
        { panel: 'agent', weight: 0.25 },
        { panel: 'navigator', weight: 0.75 },
      ],
    });
  });
});

describe('linked panel projection', () => {
  it('keeps one panel open when a linked workspace launches with several open panels', async () => {
    localStorage.setItem('shipstudio.panels.linked', '1');
    render(linkedRailTree());
    await act(async () => Promise.resolve());

    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('navigator-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('team-open-state')).toHaveTextContent('closed');
    expect(document.querySelectorAll('[data-rail-panel]')).toHaveLength(1);
    expect(document.querySelector('[data-rail-panel="agent"]')).toBeInTheDocument();
  });

  it('keeps the editor independent on the preview right and restores its floating state', async () => {
    const layout = v2Layout(
      [
        { kind: 'panels', width: 360, panels: [{ panel: 'editor', weight: 1 }] },
        { kind: 'preview' },
        { kind: 'panels', width: 430, panels: [{ panel: 'agent', weight: 1 }] },
      ],
      ['editor']
    );
    localStorage.setItem(`shipstudio.layout.project:${PROJECT}`, JSON.stringify(layout));
    localStorage.setItem('editor.pos', JSON.stringify({ left: 120, top: 80 }));
    localStorage.setItem('editor.size', JSON.stringify({ width: 330, height: 500 }));
    render(linkedRailTree());
    await act(async () => Promise.resolve());

    fireEvent.click(screen.getByRole('button', { name: 'Link panels' }));
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole('button', { name: 'Open Editor' }));
    await act(async () => Promise.resolve());

    const editorSurface = screen.getByLabelText('editor panel');
    const editorSlot = () => document.querySelector('[data-rail-panel="editor"]');
    const editorColumn = () => editorSlot()?.closest<HTMLElement>('.workspace-dock__column');
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('open');
    expect(editorSurface).not.toHaveAttribute('aria-hidden', 'true');
    expect(editorSurface).toHaveClass('dockable-panel__surface--docked');
    expect(editorColumn()).toHaveStyle({ order: '4', width: '360px' });
    expect(editorColumn()?.querySelector('.workspace-dock__resize--right')).toBeInTheDocument();
    expect(document.querySelector('.workspace-dock__center')).toHaveAttribute(
      'data-preview-adjacent',
      'left right'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Select Variables' }));
    await act(async () => Promise.resolve());
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('closed');
    expect(editorSurface).not.toHaveAttribute('aria-hidden', 'true');
    expect(editorColumn()).toHaveStyle({ order: '4', width: '360px' });

    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Edit column' }), {
      key: 'ArrowRight',
    });
    expect(editorColumn()).toHaveStyle({ width: '370px' });
    expect(
      JSON.parse(localStorage.getItem(`shipstudio.panels.linked-width:${PROJECT}`) ?? 'null')
    ).toBe(430);
    expect(readProjectLayout(PROJECT).floating).toContain('editor');
    expect(findPanelPlacement(readProjectLayout(PROJECT), 'editor')?.column).toMatchObject({
      width: 370,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Toggle Focus' }));
    await act(async () => Promise.resolve());
    expect(editorSurface).toHaveAttribute('aria-hidden', 'true');
    expect(editorSlot()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Toggle Focus' }));
    await act(async () => Promise.resolve());
    expect(editorSurface).not.toHaveAttribute('aria-hidden', 'true');
    expect(editorColumn()).toHaveStyle({ order: '4', width: '370px' });

    fireEvent.click(screen.getByRole('button', { name: 'Close variables' }));
    await act(async () => Promise.resolve());
    expect(screen.queryByTestId('variables-open-state')).toHaveTextContent('closed');
    expect(editorSurface).not.toHaveAttribute('aria-hidden', 'true');
    expect(editorSlot()).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Unlink panels' }));
    await act(async () => Promise.resolve());
    expect(editorSurface).toHaveClass('dockable-panel__surface--floating');
    expect(editorSurface).toHaveStyle({ left: '120px', top: '80px', width: '330px' });
    expect(localStorage.getItem('editor.size')).toBe('{"width":330,"height":500}');
    expect(readProjectLayout(PROJECT).floating).toContain('editor');
    expect(findPanelPlacement(readProjectLayout(PROJECT), 'editor')?.column).toMatchObject({
      width: 370,
    });
  });

  it('unlinks with no open panels when the selected panel was closed', async () => {
    render(linkedRailTree());
    await act(async () => Promise.resolve());

    fireEvent.click(screen.getByRole('button', { name: 'Link panels' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select Variables' }));
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole('button', { name: 'Close variables' }));
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole('button', { name: 'Unlink panels' }));
    await act(async () => Promise.resolve());

    expect(document.querySelectorAll('[data-rail-panel]')).toHaveLength(0);
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('closed');

    fireEvent.click(screen.getByRole('button', { name: 'Select Team' }));
    await act(async () => Promise.resolve());
    expect(screen.getByTestId('team-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('closed');
    expect(screen.getByLabelText('team panel')).not.toHaveAttribute('aria-hidden', 'true');
  });

  it('preserves open panels during Preview Focus and closes extras when linked mode resumes', async () => {
    render(linkedRailTree());
    await act(async () => Promise.resolve());

    fireEvent.click(screen.getByRole('button', { name: 'Toggle Focus' }));
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole('button', { name: 'Link panels' }));
    await act(async () => Promise.resolve());
    expect(screen.getByTestId('navigator-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('team-open-state')).toHaveTextContent('open');

    fireEvent.click(screen.getByRole('button', { name: 'Toggle Focus' }));
    await act(async () => Promise.resolve());
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('navigator-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('team-open-state')).toHaveTextContent('closed');
  });

  it('keeps panel state and preset placement coherent through the Layouts menu', async () => {
    render(linkedRailTree());
    await act(async () => Promise.resolve());

    fireEvent.click(screen.getByRole('button', { name: 'Link panels' }));
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole('button', { name: 'Open Editor' }));
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole('button', { name: 'Panel layout' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Focus' }));
    await act(async () => Promise.resolve());

    const focusPreset = LAYOUT_PRESETS.find((preset) => preset.id === 'focus')!;
    const editorOrder =
      focusPreset.layout.columns.findIndex((column) => column.kind === 'preview') + 1;
    expect(readProjectLayout(PROJECT)).toEqual(focusPreset.layout);
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('navigator-open-state')).toHaveTextContent('closed');
    const editorSurface = screen.getByLabelText('editor panel');
    expect(editorSurface).not.toHaveAttribute('aria-hidden', 'true');
    expect(editorSurface).toHaveClass('dockable-panel__surface--docked');
    expect(
      document.querySelector('[data-rail-panel="editor"]')?.closest('.workspace-dock__column')
    ).toHaveStyle({ order: String(editorOrder), width: '300px' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Team' }));
    await act(async () => Promise.resolve());
    const teamSurface = screen.getByLabelText('team panel');
    expect(teamSurface).toHaveClass('dockable-panel__surface--docked');
    expect(
      document.querySelector('[data-rail-panel="team"]')?.closest('.workspace-dock__column')
    ).toHaveStyle({ width: '420px' });

    fireEvent.click(screen.getByRole('button', { name: 'Unlink panels' }));
    await act(async () => Promise.resolve());
    expect(screen.getByTestId('team-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('closed');
    expect(teamSurface).toHaveClass('dockable-panel__surface--floating');
    expect(editorSurface).toHaveClass('dockable-panel__surface--floating');
    expect(editorSurface).not.toHaveAttribute('aria-hidden', 'true');
    expect(document.querySelectorAll('[data-rail-panel]')).toHaveLength(0);
    expect(readProjectLayout(PROJECT)).toEqual(focusPreset.layout);
  });

  it('hands rendered widths across mode changes without rewriting saved panel widths', async () => {
    const layout = v2Layout([
      { kind: 'panels', width: 600, panels: [{ panel: 'agent', weight: 1 }] },
      { kind: 'preview' },
      { kind: 'panels', width: 280, panels: [{ panel: 'variables', weight: 1 }] },
      { kind: 'panels', width: 260, panels: [{ panel: 'navigator', weight: 1 }] },
      { kind: 'panels', width: 520, panels: [{ panel: 'editor', weight: 1 }] },
      { kind: 'panels', width: 420, panels: [{ panel: 'team', weight: 1 }] },
    ]);
    localStorage.setItem(`shipstudio.layout.project:${PROJECT}`, JSON.stringify(layout));
    render(linkedRailTree());
    await act(async () => Promise.resolve());

    const savedLayout = readProjectLayout(PROJECT);
    const columnFor = (panel: PanelId) =>
      document
        .querySelector<HTMLElement>(`[data-rail-panel="${panel}"]`)
        ?.closest<HTMLElement>('.workspace-dock__column');
    expect(columnFor('agent')).toHaveStyle({ width: '600px' });

    fireEvent.click(screen.getByRole('button', { name: 'Link panels' }));
    await act(async () => Promise.resolve());
    expect(document.querySelector('.workspace-dock__column')).toHaveStyle({ width: '600px' });
    fireEvent.click(screen.getByRole('button', { name: 'Unlink panels' }));
    await act(async () => Promise.resolve());
    expect(columnFor('agent')).toHaveStyle({ width: '600px' });
    expect(readProjectLayout(PROJECT)).toEqual(savedLayout);

    fireEvent.click(screen.getByRole('button', { name: 'Select Variables' }));
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole('button', { name: 'Link panels' }));
    await act(async () => Promise.resolve());
    expect(document.querySelector('.workspace-dock__column')).toHaveStyle({ width: '280px' });
    fireEvent.click(screen.getByRole('button', { name: 'Unlink panels' }));
    await act(async () => Promise.resolve());
    expect(columnFor('variables')).toHaveStyle({ width: '280px' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Agent' }));
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole('button', { name: 'Link panels' }));
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole('button', { name: 'Select Variables' }));
    await act(async () => Promise.resolve());
    expect(document.querySelector('.workspace-dock__column')).toHaveStyle({ width: '600px' });

    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Variables column' }), {
      key: 'ArrowLeft',
    });
    expect(document.querySelector('.workspace-dock__column')).toHaveStyle({ width: '590px' });
    fireEvent.click(screen.getByRole('button', { name: 'Select Elements' }));
    await act(async () => Promise.resolve());
    expect(document.querySelector('.workspace-dock__column')).toHaveStyle({ width: '590px' });

    fireEvent.click(screen.getByRole('button', { name: 'Unlink panels' }));
    await act(async () => Promise.resolve());
    expect(columnFor('navigator')).toHaveStyle({ width: '590px' });
    expect(readProjectLayout(PROJECT)).toEqual(savedLayout);
  });

  it('carries linked resizing to a normally floating panel without saving its floating width', async () => {
    const layout = v2Layout(
      [
        { kind: 'panels', width: 420, panels: [{ panel: 'agent', weight: 1 }] },
        { kind: 'preview' },
        { kind: 'panels', width: 300, panels: [{ panel: 'team', weight: 1 }] },
      ],
      ['team']
    );
    localStorage.setItem(`shipstudio.layout.project:${PROJECT}`, JSON.stringify(layout));
    localStorage.setItem('team.size', JSON.stringify({ width: 300, height: 400 }));
    render(linkedRailTree());
    await act(async () => Promise.resolve());
    const savedLayout = readProjectLayout(PROJECT);
    const teamSurface = screen.getByLabelText('team panel');
    fireEvent.click(screen.getByRole('button', { name: 'Select Team' }));
    await act(async () => Promise.resolve());
    expect(teamSurface).toHaveClass('dockable-panel__surface--floating');
    expect(teamSurface).toHaveStyle({ width: '300px' });

    fireEvent.click(screen.getByRole('button', { name: 'Link panels' }));
    await act(async () => Promise.resolve());
    expect(document.querySelector('.workspace-dock__column')).toHaveStyle({ width: '300px' });
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Team column' }), {
      key: 'ArrowRight',
    });
    expect(document.querySelector('.workspace-dock__column')).toHaveStyle({ width: '310px' });

    fireEvent.click(screen.getByRole('button', { name: 'Unlink panels' }));
    await act(async () => Promise.resolve());
    expect(teamSurface).toHaveClass('dockable-panel__surface--floating');
    expect(teamSurface).toHaveStyle({ width: '310px' });
    expect(JSON.parse(localStorage.getItem('team.size') ?? 'null')).toEqual({
      width: 300,
      height: 400,
    });
    expect(readProjectLayout(PROJECT)).toEqual(savedLayout);
  });

  it('shows one open panel at a shared width without changing saved placements', async () => {
    const layout = v2Layout(
      [
        { kind: 'panels', width: 470, panels: [{ panel: 'agent', weight: 1 }] },
        { kind: 'preview' },
        { kind: 'panels', width: 330, panels: [{ panel: 'navigator', weight: 1 }] },
        { kind: 'panels', width: 290, panels: [{ panel: 'variables', weight: 1 }] },
        { kind: 'panels', width: 560, panels: [{ panel: 'editor', weight: 1 }] },
      ],
      ['editor']
    );
    localStorage.setItem(`shipstudio.layout.project:${PROJECT}`, JSON.stringify(layout));
    render(linkedRailTree());
    await act(async () => Promise.resolve());

    const savedBeforeLinking = readProjectLayout(PROJECT);
    const agentStateButton = screen.getByTestId('agent-state-button');
    fireEvent.click(agentStateButton);
    expect(agentStateButton).toHaveTextContent('State 1');
    expect(document.querySelectorAll('[data-rail-panel]')).toHaveLength(4);
    fireEvent.click(screen.getByRole('button', { name: 'Link panels' }));
    await act(async () => Promise.resolve());

    expect(document.querySelectorAll('[data-rail-panel]')).toHaveLength(1);
    expect(document.querySelector('[data-rail-panel="agent"]')).toBeInTheDocument();
    expect(screen.getByLabelText('agent panel')).not.toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByLabelText('navigator panel')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('navigator-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('team-open-state')).toHaveTextContent('closed');
    const column = document.querySelector<HTMLElement>('.workspace-dock__column');
    expect(column).toHaveStyle({ order: '-1', width: '470px' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Variables' }));
    await act(async () => Promise.resolve());
    expect(document.querySelectorAll('[data-rail-panel]')).toHaveLength(1);
    expect(document.querySelector('[data-rail-panel="variables"]')).toBeInTheDocument();
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('open');
    expect(column).toHaveStyle({ width: '470px' });

    const resizeHandle = screen.getByRole('separator', { name: 'Resize Variables column' });
    expect(resizeHandle).toHaveAttribute('aria-valuemin', '320');
    expect(resizeHandle).toHaveAttribute('aria-valuemax', '480');
    fireEvent.pointerDown(resizeHandle, { pointerId: 3, clientX: 420 });
    fireEvent.pointerMove(resizeHandle, { pointerId: 3, clientX: 450 });
    fireEvent.pointerUp(resizeHandle, { pointerId: 3, clientX: 450 });
    expect(column).toHaveStyle({ width: '450px' });

    fireEvent.keyDown(resizeHandle, {
      key: 'ArrowRight',
    });
    expect(column).toHaveStyle({ width: '460px' });
    expect(
      JSON.parse(localStorage.getItem(`shipstudio.panels.linked-width:${PROJECT}`) ?? 'null')
    ).toBe(460);

    fireEvent.click(screen.getByRole('button', { name: 'Close variables' }));
    await act(async () => Promise.resolve());
    expect(screen.getByLabelText('variables panel')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('closed');
    expect(document.querySelectorAll('[data-rail-panel]')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Select Elements' }));
    await act(async () => Promise.resolve());
    expect(document.querySelectorAll('[data-rail-panel]')).toHaveLength(1);
    expect(document.querySelector('[data-rail-panel="navigator"]')).toBeInTheDocument();
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('navigator-open-state')).toHaveTextContent('open');
    expect(document.querySelector('.workspace-dock__column')).toHaveStyle({
      order: '-1',
      width: '460px',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Open variables' }));
    await act(async () => Promise.resolve());
    expect(screen.getByLabelText('variables panel')).not.toHaveAttribute('aria-hidden', 'true');
    expect(document.querySelector('[data-rail-panel="variables"]')).toBeInTheDocument();
    expect(screen.getByTestId('navigator-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('open');
    expect(document.querySelector('.workspace-dock__column')).toHaveStyle({
      order: '-1',
      width: '460px',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Open Editor' }));
    await act(async () => Promise.resolve());
    const editorSurface = screen.getByLabelText('editor panel');
    expect(editorSurface).not.toHaveAttribute('aria-hidden', 'true');
    expect(editorSurface).toHaveClass('dockable-panel__surface--docked');
    expect(document.querySelector('[data-rail-panel="editor"]')).toBeInTheDocument();
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('closed');
    expect(
      document.querySelector('[data-rail-panel="variables"]')?.closest('.workspace-dock__column')
    ).toHaveStyle({
      order: '-1',
      width: '460px',
    });
    expect(
      document.querySelector('[data-rail-panel="editor"]')?.closest('.workspace-dock__column')
    ).toHaveStyle({
      order: '4',
      width: '560px',
    });

    dragHeader('editor', { x: 900, y: 300 });
    expect(readProjectLayout(PROJECT)).toEqual(savedBeforeLinking);
    expect(editorSurface).toHaveClass('dockable-panel__surface--docked');

    fireEvent.click(screen.getByRole('button', { name: 'Select Agent' }));
    await act(async () => Promise.resolve());
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('agent-state-button')).toHaveTextContent('State 1');
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('closed');
    expect(screen.getByLabelText('editor panel')).not.toHaveAttribute('aria-hidden', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Select Team' }));
    await act(async () => Promise.resolve());
    const teamSurface = screen.getByLabelText('team panel');
    expect(teamSurface).not.toHaveAttribute('aria-hidden', 'true');
    expect(teamSurface).toHaveClass('dockable-panel__surface--docked');
    expect(
      document.querySelector('[data-rail-panel="team"]')?.closest('.workspace-dock__column')
    ).toHaveStyle({
      order: '-1',
      width: '460px',
    });
    expect(screen.getByLabelText('editor panel')).not.toHaveAttribute('aria-hidden', 'true');
    const teamResizeHandle = screen.getByRole('separator', { name: 'Resize Team column' });
    expect(teamResizeHandle).toHaveAttribute('aria-valuemin', '320');
    expect(teamResizeHandle).toHaveAttribute('aria-valuemax', '480');
    fireEvent.click(screen.getByRole('button', { name: 'Toggle Team pin' }));
    await act(async () => Promise.resolve());
    expect(readProjectLayout(PROJECT).floating).toContain('team');
    expect(teamSurface).toHaveClass('dockable-panel__surface--docked');
    const savedAfterIntentionalFloat = readProjectLayout(PROJECT);
    dragHeader('team', { x: 900, y: 300 });
    expect(readProjectLayout(PROJECT)).toEqual(savedAfterIntentionalFloat);

    fireEvent.click(screen.getByRole('button', { name: 'Unlink panels' }));
    await act(async () => Promise.resolve());
    expect(document.querySelectorAll('[data-rail-panel]')).toHaveLength(0);
    expect(screen.getByTestId('agent-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('navigator-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('variables-open-state')).toHaveTextContent('closed');
    expect(screen.getByTestId('team-open-state')).toHaveTextContent('open');
    expect(teamSurface).toHaveClass('dockable-panel__surface--floating');
    expect(screen.getByLabelText('editor panel')).not.toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByLabelText('editor panel')).toHaveClass('dockable-panel__surface--floating');
    expect(readProjectLayout(PROJECT)).toEqual(savedAfterIntentionalFloat);

    fireEvent.click(screen.getByRole('button', { name: 'Select Elements' }));
    await act(async () => Promise.resolve());
    expect(screen.getByTestId('navigator-open-state')).toHaveTextContent('open');
    expect(screen.getByTestId('team-open-state')).toHaveTextContent('open');
    expect(document.querySelector('[data-rail-panel="navigator"]')).toBeInTheDocument();
  });
});

describe('vertical resizing', () => {
  it('keeps weight changes local until the horizontal divider is released', async () => {
    renderRail(
      ['agent', 'navigator'],
      v2Layout([
        {
          kind: 'panels',
          panels: [
            { panel: 'agent', weight: 0.5 },
            { panel: 'navigator', weight: 0.5 },
          ],
        },
        { kind: 'preview' },
      ])
    );
    await act(async () => Promise.resolve());
    const handle = screen.getByRole('separator', { name: 'Resize Agent and Elements panels' });
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, pointerId: 2, clientY: 450 })
      );
    });
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointermove', { bubbles: true, pointerId: 2, clientY: 300 })
      );
    });
    expect(readProjectLayout(PROJECT).columns[0]).toMatchObject({
      panels: [{ weight: 0.5 }, { weight: 0.5 }],
    });
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, pointerId: 2, clientY: 300 })
      );
    });
    const saved = readProjectLayout(PROJECT).columns[0];
    expect(saved).toMatchObject({ kind: 'panels' });
    if (saved.kind === 'panels') expect(saved.panels[0].weight).not.toBe(0.5);
  });
});

describe('two-dimensional dragging', () => {
  it('reorders a panel within a stack when released below another panel', async () => {
    renderRail(
      ['agent', 'navigator'],
      v2Layout([
        {
          kind: 'panels',
          panels: [
            { panel: 'agent', weight: 0.5 },
            { panel: 'navigator', weight: 0.5 },
          ],
        },
        { kind: 'preview' },
      ])
    );
    await act(async () => Promise.resolve());
    const header = screen.getByTestId('agent-header');
    const surface = screen.getByLabelText('agent panel');
    act(() => {
      header.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerId: 1,
          clientX: 10,
          clientY: 200,
        })
      );
      header.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 1,
          clientX: 150,
          clientY: 792,
        })
      );
    });

    expect(surface).toHaveClass('dockable-panel__surface--dragging');
    expect(surface).toHaveStyle({ left: '140px', top: '692px' });

    act(() => {
      header.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 1,
          clientX: 150,
          clientY: 792,
        })
      );
    });
    const saved = readProjectLayout(PROJECT).columns[0];
    expect(saved).toMatchObject({
      kind: 'panels',
      panels: [{ panel: 'navigator' }, { panel: 'agent' }],
    });
  });

  it('leaves a docked panel at its release position when dropped away from a rail target', async () => {
    localStorage.setItem('agent.pos', JSON.stringify({ left: 40, top: 40 }));
    renderRail(
      ['agent'],
      v2Layout([{ kind: 'panels', panels: [{ panel: 'agent', weight: 1 }] }, { kind: 'preview' }])
    );
    await act(async () => Promise.resolve());

    const header = screen.getByTestId('agent-header');
    const surface = screen.getByLabelText('agent panel');
    act(() => {
      header.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerId: 1,
          clientX: 10,
          clientY: 200,
        })
      );
      header.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 1,
          clientX: 600,
          clientY: 400,
        })
      );
      header.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 1,
          clientX: 600,
          clientY: 400,
        })
      );
    });

    expect(readProjectLayout(PROJECT).floating).toContain('agent');
    expect(surface).toHaveClass('dockable-panel__surface--floating');
    expect(surface).toHaveStyle({ left: '590px', top: '300px' });
    expect(localStorage.getItem('agent.pos')).toBe('{"left":590,"top":300}');
  });
});

describe('focus and body portals', () => {
  it('projects the agent beside the preview without changing the saved layout', async () => {
    renderRail(
      ['agent', 'navigator'],
      v2Layout(
        [{ kind: 'panels', panels: [{ panel: 'agent', weight: 1 }] }, { kind: 'preview' }],
        ['agent']
      ),
      true
    );
    await act(async () => Promise.resolve());
    expect(screen.getByTestId('preview').parentElement).not.toHaveAttribute('hidden');
    expect(screen.getByRole('separator', { name: 'Resize Agent column' })).toBeInTheDocument();
    expect(document.querySelectorAll('[data-rail-panel]')).toHaveLength(1);
    const saved = readProjectLayout(PROJECT);
    dragHeader('agent', { x: 150, y: 700 });
    expect(readProjectLayout(PROJECT)).toEqual(saved);
    expect(readProjectLayout(PROJECT).floating).toContain('agent');
  });

  it('hides other docked panels in focus and restores them on exit (#1147)', async () => {
    const layout = v2Layout([
      { kind: 'panels', panels: [{ panel: 'team', weight: 1 }] },
      { kind: 'panels', panels: [{ panel: 'agent', weight: 1 }] },
      { kind: 'preview' },
    ]);
    const view = renderRail(['agent', 'team'], layout, false);
    await act(async () => Promise.resolve());
    const teamSurface = () => screen.getByLabelText('team panel');
    const agentSurface = () => screen.getByLabelText('agent panel');
    expect(teamSurface()).not.toHaveClass('is-hidden');

    view.rerender(railTree(['agent', 'team'], true));
    await act(async () => Promise.resolve());
    expect(teamSurface()).toHaveClass('is-hidden');
    expect(teamSurface()).toHaveAttribute('inert');
    expect(agentSurface()).not.toHaveClass('is-hidden');
    expect(document.querySelector('[data-rail-panel="team"]')).toBeNull();

    view.rerender(railTree(['agent', 'team'], false));
    await act(async () => Promise.resolve());
    expect(teamSurface()).not.toHaveClass('is-hidden');
    expect(teamSurface()).not.toHaveAttribute('inert');
    expect(document.querySelector('[data-rail-panel="team"]')).not.toBeNull();
  });

  it('remeasures docked surfaces when the rail moves without changing slot size', async () => {
    let panelLeft = 0;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element
    ) {
      const element = this as HTMLElement;
      const item =
        element.dataset.railPanel ??
        element.dataset.preview ??
        element.closest<HTMLElement>('[data-rail-panel]')?.dataset.railPanel;
      const rects: Record<string, [number, number, number, number]> = {
        agent: [panelLeft, panelLeft + 100, 100, 800],
        true: [300, 900, 100, 800],
      };
      const [left, right, top, bottom] = rects[item ?? ''] ?? [0, 1200, 100, 800];
      return {
        left,
        right,
        top,
        bottom,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    });

    renderRail(
      ['agent'],
      v2Layout([{ kind: 'panels', panels: [{ panel: 'agent', weight: 1 }] }, { kind: 'preview' }])
    );
    await act(async () => Promise.resolve());

    const railObserver = resizeObserverInstances.find((observer) =>
      observer.observed.some((element) =>
        (element as HTMLElement).classList.contains('workspace-dock')
      )
    );
    expect(railObserver).toBeDefined();

    panelLeft = 174;
    act(() => railObserver?.trigger());

    expect(screen.getByLabelText('agent panel')).toHaveStyle({ left: '174px' });
  });

  it('remeasures surviving docked surfaces when a preceding panel closes', async () => {
    let agentVisible = true;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element
    ) {
      const element = this as HTMLElement;
      const item =
        element.dataset.railPanel ??
        element.dataset.preview ??
        element.closest<HTMLElement>('[data-rail-panel]')?.dataset.railPanel;
      const lefts: Record<string, number> = {
        agent: 0,
        navigator: agentVisible ? 180 : 0,
        true: agentVisible ? 360 : 180,
      };
      const left = lefts[item ?? ''] ?? 0;
      const width = item === 'true' ? 600 : 180;
      const top = 100;
      const bottom = 800;
      return {
        left,
        right: left + width,
        top,
        bottom,
        width,
        height: bottom - top,
        x: left,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    });

    localStorage.setItem(
      `shipstudio.layout.project:${PROJECT}`,
      JSON.stringify(
        v2Layout([
          { kind: 'panels', panels: [{ panel: 'agent', weight: 1 }] },
          { kind: 'panels', panels: [{ panel: 'navigator', weight: 1 }] },
          { kind: 'preview' },
        ])
      )
    );

    const workspace = (showAgent: boolean) => (
      <PanelDockProvider projectPath={PROJECT}>
        <WorkspaceDock preview={<div data-testid="preview" />}>
          <TestPanel panel="agent" visible={showAgent} />
          <TestPanel panel="navigator" />
        </WorkspaceDock>
      </PanelDockProvider>
    );
    const view = render(workspace(true));
    await act(async () => Promise.resolve());

    const navigatorSurface = screen.getByLabelText('navigator panel');
    expect(navigatorSurface).toHaveStyle({ left: '180px' });

    agentVisible = false;
    view.rerender(workspace(false));
    await act(async () => Promise.resolve());

    expect(navigatorSurface).toHaveStyle({ left: '0px' });
  });

  it('keeps the preview DOM node stable while column layout changes', async () => {
    const preview = <div data-testid="preview" />;
    const { rerender } = render(
      <PanelDockProvider projectPath={PROJECT}>
        <WorkspaceDock preview={preview}>
          <TestPanel panel="agent" />
          <TestPanel panel="editor" />
        </WorkspaceDock>
      </PanelDockProvider>
    );
    await act(async () => Promise.resolve());
    const previewNode = screen.getByTestId('preview');
    rerender(
      <PanelDockProvider projectPath={PROJECT}>
        <WorkspaceDock preview={preview}>
          <TestPanel panel="editor" />
          <TestPanel panel="agent" />
        </WorkspaceDock>
      </PanelDockProvider>
    );
    expect(screen.getByTestId('preview')).toBe(previewNode);
  });

  it('keeps preview sibling order stable while changing its visual flex order', async () => {
    const initial = v2Layout([
      { kind: 'panels', panels: [{ panel: 'agent', weight: 1 }] },
      { kind: 'preview' },
      { kind: 'panels', panels: [{ panel: 'editor', weight: 1 }] },
    ]);
    const next = v2Layout([
      { kind: 'preview' },
      { kind: 'panels', panels: [{ panel: 'agent', weight: 1 }] },
      { kind: 'panels', panels: [{ panel: 'editor', weight: 1 }] },
    ]);
    const previewFrame = <iframe title="preview" />;
    localStorage.setItem(`shipstudio.layout.project:${PROJECT}`, JSON.stringify(initial));
    const view = render(
      <PanelDockProvider projectPath={PROJECT}>
        <WorkspaceDock preview={previewFrame}>
          <TestPanel panel="agent" />
          <TestPanel panel="editor" />
        </WorkspaceDock>
      </PanelDockProvider>
    );
    await act(async () => Promise.resolve());
    const rail = view.container.querySelector('.workspace-dock')!;
    const beforeChildren = [...rail.children];
    const preview = rail.querySelector('[data-preview="true"]')!;
    const beforeIndex = beforeChildren.indexOf(preview);
    const beforeVisualOrder = getComputedStyle(preview).order;
    view.rerender(
      <PanelDockProvider projectPath={PROJECT}>
        <WorkspaceDock preview={previewFrame}>
          <TestPanel panel="agent" />
          <TestPanel panel="editor" />
        </WorkspaceDock>
        <ApplyLayout layout={next} />
      </PanelDockProvider>
    );
    await act(async () => Promise.resolve());
    const afterChildren = [...rail.children];
    expect(afterChildren[beforeIndex]).toBe(preview);
    expect(getComputedStyle(preview).order).not.toBe(beforeVisualOrder);
  });
});

describe('preview gutter adjacency', () => {
  it.each([
    {
      name: 'left',
      panels: ['agent'] as PanelId[],
      layout: v2Layout([
        { kind: 'panels', panels: [{ panel: 'agent', weight: 1 }] },
        { kind: 'preview' },
      ]),
      focusMode: false,
      expected: 'left',
    },
    {
      name: 'right',
      panels: ['agent'] as PanelId[],
      layout: v2Layout([
        { kind: 'preview' },
        { kind: 'panels', panels: [{ panel: 'agent', weight: 1 }] },
      ]),
      focusMode: false,
      expected: 'right',
    },
    {
      name: 'both',
      panels: ['agent', 'navigator'] as PanelId[],
      layout: v2Layout([
        { kind: 'panels', panels: [{ panel: 'agent', weight: 1 }] },
        { kind: 'preview' },
        { kind: 'panels', panels: [{ panel: 'navigator', weight: 1 }] },
      ]),
      focusMode: false,
      expected: 'left right',
    },
    {
      name: 'empty',
      panels: [] as PanelId[],
      layout: v2Layout([{ kind: 'preview' }]),
      focusMode: false,
      expected: null,
    },
    {
      name: 'Focus projection',
      panels: ['agent'] as PanelId[],
      layout: v2Layout([
        { kind: 'preview' },
        { kind: 'panels', panels: [{ panel: 'agent', weight: 1 }] },
      ]),
      focusMode: true,
      expected: 'left',
    },
  ])('marks the $name preview edge(s)', ({ panels, layout, focusMode, expected }) => {
    renderRail(panels, layout, focusMode);
    const preview = document.querySelector('.workspace-dock__center');
    if (expected) {
      expect(preview).toHaveAttribute('data-preview-adjacent', expected);
    } else {
      expect(preview).not.toHaveAttribute('data-preview-adjacent');
    }
  });

  it.each([
    {
      name: 'full-width frame',
      frameClass: 'preview-frame-grid preview-frame-grid--full-width',
    },
    {
      name: 'constrained Desktop breakpoint frame',
      frameClass: 'preview-frame-grid',
    },
  ])('includes a gutter paint rule beside a $name', ({ frameClass }) => {
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>');
    const testDocument = dom.window.document;
    const style = testDocument.createElement('style');
    style.textContent = dockStyles;
    testDocument.head.append(style);

    const center = testDocument.createElement('div');
    center.className = 'workspace-dock__center';
    center.dataset.previewAdjacent = 'left';
    const viewport = testDocument.createElement('div');
    viewport.className = 'preview-viewport';
    const frame = testDocument.createElement('div');
    frame.className = frameClass;
    viewport.append(frame);
    center.append(viewport);
    testDocument.body.append(center);

    const backgroundImage = dom.window.getComputedStyle(viewport).backgroundImage;
    dom.window.close();

    expect(backgroundImage).toContain('linear-gradient');
  });
});
