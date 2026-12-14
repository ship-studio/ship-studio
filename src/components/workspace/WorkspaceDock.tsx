/** The workspace rail: a horizontal row of panel columns and the preview. */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { PanelResizeHandle } from '../primitives/PanelResizeHandle';
import {
  useDefaultWidth,
  useDockDrag,
  usePanelDock,
  usePresentPanels,
} from '../../contexts/PanelDockContext';
import type { RailBounds, RailGeometry, RailPanelRect, RailColumnRect } from '../../lib/dockDrag';
import {
  PANEL_IDS,
  LINKED_PANEL_IDS,
  PANEL_META,
  columnWidthOf,
  columnWidthBounds,
  findPanelPlacement,
  isDocked,
  sideOf,
  type PanelColumn,
  type PanelId,
  type PanelPlacement,
} from '../../lib/workspaceLayout';
import {
  readProjectFocusSplitRatio,
  readProjectLinkedPanelWidth,
  writeProjectLinkedPanelWidth,
  writeProjectFocusSplitRatio,
} from '../../lib/workspaceLayoutStore';
import { focusSplitBounds, focusSplitRatio, focusSplitWidth } from '../../lib/workspaceFocusSplit';

const MAX_DOCKED_FRACTION = 0.75;
const LINKED_PANEL_BOUNDS = columnWidthBounds({
  kind: 'panels',
  panels: LINKED_PANEL_IDS.map((panel) => ({ panel, weight: 1 })),
});

interface WorkspaceDockProps {
  preview: ReactNode;
  focusMode?: boolean;
  children?: ReactNode;
}

interface RenderPanelColumn {
  sourceIndex: number;
  displayOrder?: number;
  column: PanelColumn;
  panels: PanelPlacement[];
  linkedPanelMode?: boolean;
  linkedEditorMode?: boolean;
  displaySide?: 'left' | 'right';
}

/**
 * Render the workspace rail and keep its portaled panel surfaces aligned with
 * the current dock geometry.
 */
export function WorkspaceDock({ preview, focusMode = false, children }: WorkspaceDockProps) {
  const {
    projectPath,
    layout,
    measureRef,
    previewFullscreen,
    setDragDisabled,
    slots,
    singlePanelModeEnabled,
    activePanel,
    setActivePanel,
  } = usePanelDock();
  const present = usePresentPanels();
  const railRef = useRef<HTMLDivElement>(null);
  const [railWidth, setRailWidth] = useState(0);
  const presentSet = useMemo(() => {
    const panels = new Set(present);
    if (focusMode) panels.add('agent');
    return panels;
  }, [focusMode, present]);
  const linkedPanelCandidates = useMemo(
    () => LINKED_PANEL_IDS.filter((panel) => presentSet.has(panel)),
    [presentSet]
  );
  const activeLinkedPanel =
    singlePanelModeEnabled && !focusMode
      ? (linkedPanelCandidates.find((panel) => panel === activePanel) ??
        linkedPanelCandidates[0] ??
        null)
      : null;
  const previousFocusMode = useRef(focusMode);

  useLayoutEffect(() => {
    const returningFromFocus = previousFocusMode.current && !focusMode;
    previousFocusMode.current = focusMode;
    if (!singlePanelModeEnabled || focusMode) return;

    // Resolve the initial linked selection, clear a closed final panel, and
    // collapse panels restored by Focus. Ordinary feature openings select
    // themselves after their owner updates its open state.
    if (activePanel === null) {
      const first = linkedPanelCandidates[0];
      if (first) setActivePanel(first);
    } else if (linkedPanelCandidates.length === 0) {
      setActivePanel(null);
    } else if (returningFromFocus) {
      setActivePanel(
        linkedPanelCandidates.includes(activePanel) ? activePanel : linkedPanelCandidates[0]
      );
    }
  }, [activePanel, focusMode, linkedPanelCandidates, setActivePanel, singlePanelModeEnabled]);

  useLayoutEffect(() => {
    setDragDisabled(focusMode || singlePanelModeEnabled);
    return () => setDragDisabled(false);
  }, [focusMode, setDragDisabled, singlePanelModeEnabled]);

  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;

    // Docked panel surfaces are portaled to the document body and positioned
    // from their rail slots. A sidebar collapse can move the whole rail while
    // leaving each slot's size unchanged, so the panel-local ResizeObservers
    // have nothing to report. Observe the rail's available geometry and tell
    // every surface to remeasure when its containing workspace moves.
    const measure = () => {
      const nextWidth = rail.clientWidth || Math.round(rail.getBoundingClientRect().width);
      setRailWidth((current) => (current === nextWidth ? current : nextWidth));
      slots.pingGeometry();
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(rail);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [slots]);

  const renderColumns: (RenderPanelColumn | { sourceIndex: number; preview: true })[] = [];
  const linkedProjection = singlePanelModeEnabled && !focusMode;
  const previewSourceIndex = layout.columns.findIndex((column) => column.kind === 'preview');
  const linkedPlacement = activeLinkedPanel
    ? findPanelPlacement(layout, activeLinkedPanel)?.placement
    : undefined;
  const editorLocation = findPanelPlacement(layout, 'editor');
  for (const [sourceIndex, column] of layout.columns.entries()) {
    if (column.kind === 'preview') {
      renderColumns.push({ sourceIndex, preview: true });
      continue;
    }
    if (linkedProjection) continue;
    if (focusMode && !column.panels.some((placement) => placement.panel === 'agent')) continue;
    const panels = column.panels.filter(
      (placement) =>
        presentSet.has(placement.panel) &&
        (focusMode ? placement.panel === 'agent' : isDocked(layout, placement.panel))
    );
    if (panels.length > 0) renderColumns.push({ sourceIndex, column, panels });
  }
  if (linkedProjection && activeLinkedPanel && linkedPlacement) {
    // Linked mode is a temporary projection: all panels share one stable slot
    // at the far left of the rail, regardless of their saved dock/float state
    // or their position in the ordinary layout.
    renderColumns.unshift({
      sourceIndex: -1,
      displayOrder: -1,
      column: { kind: 'panels', panels: [linkedPlacement] },
      panels: [linkedPlacement],
      linkedPanelMode: true,
      displaySide: 'left',
    });
  }
  if (linkedProjection && presentSet.has('editor') && editorLocation) {
    // Edit remains an independent panel in linked mode. Its measured slot is
    // temporarily placed immediately to the right of Preview, while its saved
    // column index and width continue to come from the ordinary layout.
    renderColumns.push({
      sourceIndex: editorLocation.columnIndex,
      displayOrder: previewSourceIndex + 1,
      column: editorLocation.column,
      panels: [editorLocation.placement],
      linkedEditorMode: true,
      displaySide: 'right',
    });
  }

  // Visibility is owned by each panel, outside the layout model. Closing one
  // can therefore remove a preceding column without changing the layout key
  // or the surviving panel's slot element or size. Broadcast after the rail's
  // rendered slot structure changes so body-portaled surfaces remeasure their
  // new viewport positions before paint.
  const geometryKey = renderColumns
    .map((column) =>
      'preview' in column
        ? `preview:${column.sourceIndex}`
        : `${column.sourceIndex}:${column.panels.map((placement) => placement.panel).join(',')}`
    )
    .join(';');

  useLayoutEffect(() => {
    slots.pingGeometry();
  }, [geometryKey, slots]);

  useEffect(() => {
    measureRef.current = () => {
      const rail = railRef.current;
      const railRect = rail?.getBoundingClientRect();
      const bounds: RailBounds = railRect
        ? { left: railRect.left, right: railRect.right, top: railRect.top, bottom: railRect.bottom }
        : { left: 0, right: 0, top: 0, bottom: 0 };
      const columns: RailColumnRect[] = [];
      const panels: RailPanelRect[] = [];
      for (const node of rail?.querySelectorAll<HTMLElement>('[data-rail-column]') ?? []) {
        const sourceIndex = Number(node.dataset.columnIndex);
        if (!Number.isInteger(sourceIndex)) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const preview = node.dataset.preview === 'true';
        columns.push({
          columnIndex: sourceIndex,
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          preview,
        });
        if (preview) continue;
        for (const panelNode of node.querySelectorAll<HTMLElement>('[data-rail-panel]')) {
          const panel = panelNode.dataset.railPanel as PanelId | undefined;
          const panelIndex = Number(panelNode.dataset.panelIndex);
          if (!panel || !Number.isInteger(panelIndex)) continue;
          const panelRect = panelNode.getBoundingClientRect();
          if (panelRect.width <= 0 || panelRect.height <= 0) continue;
          panels.push({
            panel,
            columnIndex: sourceIndex,
            panelIndex,
            left: panelRect.left,
            right: panelRect.right,
            top: panelRect.top,
            bottom: panelRect.bottom,
          });
        }
      }
      columns.sort((a, b) => a.left - b.left);
      return { columns, panels, bounds } satisfies RailGeometry;
    };
    return () => {
      measureRef.current = null;
    };
  }, [measureRef, renderColumns.length]);

  const [chromeTop, setChromeTop] = useState(0);
  useEffect(() => {
    if (!previewFullscreen) return;
    const measure = () => {
      const header =
        document.querySelector('.workspace-header') ??
        document.querySelector('.workspace-titlebar');
      setChromeTop(header ? Math.round(header.getBoundingClientRect().bottom) : 0);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [previewFullscreen]);

  const panelColumns = renderColumns
    .filter((column): column is RenderPanelColumn => !('preview' in column))
    .sort((left, right) => {
      const leftPanel = left.panels[0]?.panel;
      const rightPanel = right.panels[0]?.panel;
      return PANEL_IDS.indexOf(leftPanel) - PANEL_IDS.indexOf(rightPanel);
    });
  const previewColumn = renderColumns.find((column) => 'preview' in column);
  const dockedColumnCount = panelColumns.length;
  const orderedColumns = [...renderColumns].sort((left, right) => {
    const orderOf = (column: (typeof renderColumns)[number]) =>
      focusMode
        ? 'preview' in column
          ? 1
          : 0
        : 'preview' in column
          ? column.sourceIndex
          : (column.displayOrder ?? column.sourceIndex);
    return orderOf(left) - orderOf(right);
  });
  const previewPosition = orderedColumns.findIndex((column) => 'preview' in column);
  const previewAdjacent: string[] = [];
  if (previewPosition > 0 && !('preview' in orderedColumns[previewPosition - 1])) {
    previewAdjacent.push('left');
  }
  if (
    previewPosition >= 0 &&
    previewPosition < orderedColumns.length - 1 &&
    !('preview' in orderedColumns[previewPosition + 1])
  ) {
    previewAdjacent.push('right');
  }

  return (
    <div
      ref={railRef}
      className="workspace-dock"
      data-fullscreen={previewFullscreen ? 'true' : undefined}
      style={
        previewFullscreen
          ? ({ '--dock-fullscreen-top': `${chromeTop}px` } as CSSProperties)
          : undefined
      }
    >
      {/* Keep panel columns in a deterministic DOM order. The preview wrapper
          is always the next sibling, even when its visual flex order changes;
          this protects an iframe from being physically reparented/reloaded. */}
      {panelColumns.map((column) => (
        <WorkspaceDockColumn
          key={
            column.linkedPanelMode
              ? 'linked-panel-column'
              : column.linkedEditorMode
                ? `linked-editor-column-${column.sourceIndex}`
                : `column-${column.sourceIndex}`
          }
          sourceIndex={column.sourceIndex}
          displayOrder={column.displayOrder}
          column={column.column}
          panels={column.panels}
          dockedColumnCount={dockedColumnCount}
          focusMode={focusMode}
          linkedPanelMode={column.linkedPanelMode ?? false}
          displaySideOverride={column.displaySide}
          focusRailWidth={railWidth}
          projectPath={projectPath}
        />
      ))}
      <div
        key="preview"
        className="workspace-dock__center"
        data-preview-adjacent={previewAdjacent.length > 0 ? previewAdjacent.join(' ') : undefined}
        data-rail-column
        data-column-index={
          previewColumn && 'preview' in previewColumn ? previewColumn.sourceIndex : -1
        }
        data-preview="true"
        style={{
          order: focusMode
            ? 1
            : previewColumn && 'preview' in previewColumn
              ? previewColumn.sourceIndex
              : 0,
        }}
      >
        {preview}
      </div>
      {children}
      <DockDropIndicator />
    </div>
  );
}

interface WorkspaceDockColumnProps {
  sourceIndex: number;
  displayOrder?: number;
  column: PanelColumn;
  panels: PanelPlacement[];
  dockedColumnCount: number;
  focusMode: boolean;
  linkedPanelMode: boolean;
  displaySideOverride?: 'left' | 'right';
  focusRailWidth: number;
  projectPath: string;
}

function WorkspaceDockColumn({
  sourceIndex,
  displayOrder,
  column,
  panels,
  dockedColumnCount,
  focusMode,
  linkedPanelMode,
  displaySideOverride,
  focusRailWidth,
  projectPath,
}: WorkspaceDockColumnProps) {
  const { layout, slots, setColumnWidth, setPanelWeights, panelWidthHandoff } = usePanelDock();
  const drag = useDockDrag();
  const preferredWidths = {
    agent: useDefaultWidth('agent'),
    navigator: useDefaultWidth('navigator'),
    pages: useDefaultWidth('pages'),
    variables: useDefaultWidth('variables'),
    add: useDefaultWidth('add'),
    editor: useDefaultWidth('editor'),
    team: useDefaultWidth('team'),
    assets: useDefaultWidth('assets'),
    files: useDefaultWidth('files'),
  };
  const railColumnRef = useRef<HTMLDivElement>(null);
  const slotRefs = useRef(new Map<PanelId, HTMLDivElement>());
  const signature = JSON.stringify(
    column.panels.map((placement) => [placement.panel, placement.weight])
  );
  const initialWeights = Object.fromEntries(
    column.panels.map((placement) => [placement.panel, placement.weight])
  );
  const [weights, setWeights] = useState<Record<string, number>>(() => initialWeights);
  const weightsRef = useRef(weights);
  const visiblePanelSignature = panels.map((placement) => placement.panel).join('|');
  // A floating panel keeps its structural weight so it can return to the same
  // place and size, but it must not reserve visual space while it is away.
  // Renormalise only the rendered slots; the committed layout remains intact.
  const visibleWeightTotal = Math.max(
    Number.EPSILON,
    panels.reduce((total, placement) => total + (weights[placement.panel] ?? placement.weight), 0)
  );
  useLayoutEffect(() => {
    // The structural layout is the committed source of truth. Local weights
    // are only a transient view while a divider is held.
    const next = Object.fromEntries(JSON.parse(signature) as [PanelId, number][]) as Record<
      string,
      number
    >;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setWeights(next);
    weightsRef.current = next;
  }, [signature]);

  const columnBounds = linkedPanelMode ? LINKED_PANEL_BOUNDS : columnWidthBounds(column);
  const preferredWidth = Math.max(
    columnBounds.defaultWidth,
    ...panels.map(
      (placement) => preferredWidths[placement.panel] ?? PANEL_META[placement.panel].defaultWidth
    )
  );
  const fallbackWidth = Math.max(
    columnBounds.minWidth,
    Math.min(columnBounds.maxWidth, preferredWidth)
  );
  const hasWidthHandoff =
    !linkedPanelMode &&
    !focusMode &&
    panelWidthHandoff?.projectPath === projectPath &&
    column.panels.some((placement) => placement.panel === panelWidthHandoff.panel);
  const committedWidth = linkedPanelMode
    ? readProjectLinkedPanelWidth(projectPath)
    : hasWidthHandoff
      ? panelWidthHandoff.width
      : columnWidthOf(layout, sourceIndex, fallbackWidth);
  const [width, setWidth] = useState(committedWidth);
  const widthRef = useRef(committedWidth);
  const resizeStartWidthRef = useRef(committedWidth);
  const [focusRatioOverride, setFocusRatioOverride] = useState<{
    projectPath: string;
    ratio: number;
  } | null>(null);
  const focusRatio =
    focusRatioOverride?.projectPath === projectPath
      ? focusRatioOverride.ratio
      : readProjectFocusSplitRatio(projectPath);
  const focusBounds = focusSplitBounds(focusRailWidth);
  const focusWidth = focusSplitWidth(focusRailWidth, focusRatio);
  const renderedWidth = focusMode ? focusWidth : width;
  useLayoutEffect(() => {
    if (focusMode) {
      widthRef.current = focusWidth;
      return;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setWidth(committedWidth);
    widthRef.current = committedWidth;
  }, [committedWidth, focusMode, focusWidth]);

  const setLocalWidth = useCallback(
    (next: number) => {
      const previous = widthRef.current;
      widthRef.current = next;
      if (focusMode) {
        if (next !== previous) {
          setFocusRatioOverride({
            projectPath,
            ratio: focusSplitRatio(next, focusRailWidth),
          });
        }
      } else {
        setWidth(next);
      }
    },
    [focusMode, focusRailWidth, projectPath]
  );

  useLayoutEffect(() => {
    slots.pingGeometry();
  }, [slots, width, weights, panels.length, focusMode]);

  const [slotHeights, setSlotHeights] = useState<Record<string, number>>({});
  useLayoutEffect(() => {
    const panelIds = visiblePanelSignature.split('|').filter(Boolean) as PanelId[];
    const next = Object.fromEntries(
      panelIds.flatMap((panel) => {
        const height = slotRefs.current.get(panel)?.getBoundingClientRect().height;
        return height && height > 0 ? [[panel, height]] : [];
      })
    );
    setSlotHeights(next);
  }, [visiblePanelSignature, weights, width, focusMode]);

  const minWidth = focusMode
    ? focusBounds.minWidth
    : linkedPanelMode || hasWidthHandoff
      ? Math.min(columnBounds.minWidth, committedWidth)
      : Math.max(...panels.map((placement) => PANEL_META[placement.panel].minWidth));
  const maxWidthForColumn = focusMode
    ? focusBounds.maxWidth
    : linkedPanelMode || hasWidthHandoff
      ? Math.max(columnBounds.maxWidth, committedWidth)
      : Math.min(...panels.map((placement) => PANEL_META[placement.panel].maxWidth));
  const displaySide = focusMode ? 'left' : (displaySideOverride ?? sideOf(layout, panels[0].panel));
  const maxWidth = useCallback(() => {
    if (focusMode) return focusBounds.maxWidth;
    const railWidth = railColumnRef.current?.parentElement?.clientWidth ?? 0;
    if (railWidth <= 0) return maxWidthForColumn;
    const share = (railWidth * MAX_DOCKED_FRACTION) / Math.max(1, dockedColumnCount);
    return Math.max(minWidth, Math.min(maxWidthForColumn, share));
  }, [dockedColumnCount, focusBounds.maxWidth, focusMode, maxWidthForColumn, minWidth]);
  const clampWidth = useCallback(
    (next: number) => Math.round(Math.max(minWidth, Math.min(next, maxWidth()))),
    [maxWidth, minWidth]
  );

  const resizeWidthTo = useCallback(
    (clientX: number) => {
      const rect = railColumnRef.current?.getBoundingClientRect();
      if (!rect) return;
      const next = displaySide === 'left' ? clientX - rect.left : rect.right - clientX;
      setLocalWidth(clampWidth(next));
    },
    [clampWidth, displaySide, setLocalWidth]
  );
  const resizeWidthBy = useCallback(
    (delta: number) => {
      const previous = widthRef.current;
      const next = clampWidth(previous + delta);
      if (next === previous) return;
      setLocalWidth(next);
      if (focusMode) {
        writeProjectFocusSplitRatio(projectPath, focusSplitRatio(next, focusRailWidth));
      } else if (linkedPanelMode) {
        writeProjectLinkedPanelWidth(projectPath, next);
      } else {
        setColumnWidth(sourceIndex, next);
      }
      window.dispatchEvent(new Event('resize'));
    },
    [
      clampWidth,
      focusMode,
      focusRailWidth,
      linkedPanelMode,
      projectPath,
      setColumnWidth,
      setLocalWidth,
      sourceIndex,
    ]
  );
  const commitWidth = useCallback(
    (dragging: boolean) => {
      if (dragging) {
        resizeStartWidthRef.current = widthRef.current;
        return;
      }
      if (focusMode) {
        if (widthRef.current !== resizeStartWidthRef.current) {
          const ratio = focusSplitRatio(widthRef.current, focusRailWidth);
          setFocusRatioOverride({ projectPath, ratio });
          writeProjectFocusSplitRatio(projectPath, ratio);
        }
      } else if (!linkedPanelMode) {
        setColumnWidth(sourceIndex, widthRef.current);
      }
      if (linkedPanelMode) writeProjectLinkedPanelWidth(projectPath, widthRef.current);
      window.dispatchEvent(new Event('resize'));
    },
    [focusMode, focusRailWidth, linkedPanelMode, projectPath, setColumnWidth, sourceIndex]
  );

  const updatePair = useCallback(
    (before: PanelId, after: PanelId, beforePixels: number) => {
      const beforeNode = slotRefs.current.get(before);
      const afterNode = slotRefs.current.get(after);
      const columnNode = railColumnRef.current;
      if (!beforeNode || !afterNode || !columnNode) return;
      const beforeRect = beforeNode.getBoundingClientRect();
      const afterRect = afterNode.getBoundingClientRect();
      const span = Math.max(1, afterRect.bottom - beforeRect.top);
      const minBefore = PANEL_META[before].minHeight;
      const minAfter = PANEL_META[after].minHeight;
      const pixels = Math.max(minBefore, Math.min(span - minAfter, beforePixels));
      const beforeWeight = weightsRef.current[before] ?? 1;
      const afterWeight = weightsRef.current[after] ?? 1;
      const total = beforeWeight + afterWeight;
      const ratio = pixels / span;
      const next = {
        ...weightsRef.current,
        [before]: total * ratio,
        [after]: total * (1 - ratio),
      };
      weightsRef.current = next;
      setWeights(next);
    },
    [setWeights]
  );

  const renderPanel = (placement: PanelPlacement, panelIndex: number) => {
    const panel = placement.panel;
    const next = panels[panelIndex + 1]?.panel;
    const value = slotHeights[panel] ?? PANEL_META[panel].minHeight;
    const handle = next ? (
      <PanelResizeHandle
        value={value}
        min={PANEL_META[panel].minHeight}
        max={Math.max(
          PANEL_META[panel].minHeight,
          value + (slotHeights[next] ?? PANEL_META[next].minHeight) - PANEL_META[next].minHeight
        )}
        label={`Resize ${PANEL_META[panel].label} and ${PANEL_META[next].label} panels`}
        orientation="horizontal"
        onResize={(clientY) => {
          const rect = slotRefs.current.get(panel)?.getBoundingClientRect();
          if (rect) updatePair(panel, next, clientY - rect.top);
        }}
        onResizeBy={(delta) => updatePair(panel, next, value + delta)}
        onDragChange={(dragging) => {
          if (!dragging) {
            setPanelWeights(sourceIndex, weightsRef.current);
            window.dispatchEvent(new Event('resize'));
          }
        }}
        className="workspace-dock__stack-resize"
      />
    ) : null;
    return (
      <WorkspaceDockPanelSlot
        key={panel}
        panel={panel}
        panelIndex={panelIndex}
        weight={(weights[panel] ?? placement.weight) / visibleWeightTotal}
        slotRefs={slotRefs}
        slots={slots}
        dragPanel={drag?.panel === panel}
        resizeHandle={handle}
      />
    );
  };

  const order = focusMode ? 0 : (displayOrder ?? sourceIndex);

  return (
    <div
      ref={railColumnRef}
      className="workspace-dock__column"
      data-rail-column
      data-column-index={sourceIndex}
      style={{
        order,
        width: renderedWidth,
        minWidth: renderedWidth,
        maxWidth: renderedWidth,
      }}
    >
      {panels.map(renderPanel)}
      <PanelResizeHandle
        value={renderedWidth}
        min={minWidth}
        max={maxWidthForColumn}
        label={`Resize ${panels.map((placement) => PANEL_META[placement.panel].label).join(' and ')} column`}
        onResize={resizeWidthTo}
        onResizeBy={resizeWidthBy}
        onDragChange={commitWidth}
        className={`workspace-dock__resize workspace-dock__resize--${displaySide}`}
      />
    </div>
  );
}

interface WorkspaceDockPanelSlotProps {
  panel: PanelId;
  panelIndex: number;
  weight: number;
  slotRefs: React.MutableRefObject<Map<PanelId, HTMLDivElement>>;
  slots: ReturnType<typeof usePanelDock>['slots'];
  dragPanel: boolean;
  resizeHandle: ReactNode;
}

function assignSlotNode(
  slotRefs: React.MutableRefObject<Map<PanelId, HTMLDivElement>>,
  slots: ReturnType<typeof usePanelDock>['slots'],
  panel: PanelId,
  node: HTMLDivElement | null
) {
  if (node) {
    slotRefs.current.set(panel, node);
    slots.set(panel, node);
  } else {
    slotRefs.current.delete(panel);
    slots.set(panel, null);
  }
}

function WorkspaceDockPanelSlot({
  panel,
  panelIndex,
  weight,
  slotRefs,
  slots,
  dragPanel,
  resizeHandle,
}: WorkspaceDockPanelSlotProps) {
  const assignRef = useCallback(
    (node: HTMLDivElement | null) => assignSlotNode(slotRefs, slots, panel, node),
    [panel, slotRefs, slots]
  );

  return (
    <div
      ref={assignRef}
      className={`workspace-dock__slot${dragPanel ? ' workspace-dock__slot--lifted' : ''}`}
      data-rail-panel={panel}
      data-panel={panel}
      data-panel-index={panelIndex}
      style={{ flex: `${weight} 1 0`, minHeight: PANEL_META[panel].minHeight }}
    >
      {resizeHandle}
    </div>
  );
}

function DockDropIndicator() {
  const drag = useDockDrag();
  if (!drag) return null;
  const label = PANEL_META[drag.panel].label;
  return createPortal(
    <>
      {drag.target.kind === 'column' && (
        <div
          className="workspace-dock__drop-line workspace-dock__drop-line--column"
          style={{
            left: drag.target.x,
            top: drag.target.top,
            height: drag.target.bottom - drag.target.top,
          }}
          aria-hidden
        />
      )}
      {drag.target.kind === 'stack' && (
        <div
          className="workspace-dock__drop-line workspace-dock__drop-line--stack"
          style={{
            left: drag.target.left,
            top: drag.target.y,
            width: drag.target.right - drag.target.left,
          }}
          aria-hidden
        />
      )}
      <div
        className="workspace-dock__drag-chip"
        style={{ left: drag.point.x, top: drag.point.y }}
        role="status"
        aria-live="polite"
      >
        <span className="workspace-dock__drag-chip-name">{label}</span>
        <span className="workspace-dock__drag-chip-hint">{drag.hint}</span>
      </div>
    </>,
    document.body
  );
}
