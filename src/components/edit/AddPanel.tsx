/** Shared structural element palette, with click and pointer-driven insertion. */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { CloseIcon, ContractVerticalIcon, ExpandVerticalIcon, PinIcon } from '@/components/icons';
import type { ElementSignature } from '../../lib/edit';
import {
  ASTRO_ELEMENT_KINDS,
  ELEMENT_KINDS,
  SVG_SHAPE_ELEMENTS,
  VOID_ELEMENTS,
  type ElementKind,
  type InsertPosition,
} from '../../lib/edit-structure';
import type { PanelDockBinding } from '../../contexts/PanelDockContext';
import { Button } from '../primitives/Button';
import { DockablePanel } from '../primitives/DockablePanel';
import { IconButton } from '../primitives/IconButton';
import { SearchField } from '../primitives/SearchField';
import { ToggleButton } from '../primitives/ToggleButton';
import { ELEMENT_ICONS } from './element-icons';
import { PropSection } from './PropSection';
import { useCommands } from '../../commands/useCommands';
import type { PaletteCtx } from '../../commands/types';
import type { ProjectType } from '../../lib/static-server';

interface Props {
  dock: PanelDockBinding | undefined;
  docked: boolean;
  visible: boolean;
  editorSupported: boolean;
  editModeActive: boolean;
  projectType?: ProjectType;
  busy: boolean;
  selection: ElementSignature | null;
  onToggleDocked: () => void;
  onClose: () => void;
  onInsert: (position: InsertPosition, kind: ElementKind) => void | Promise<void>;
  onToast: (message: string, type?: 'success' | 'error' | 'info') => void;
  onBeginInsertDrag: (gestureId: string, kind: ElementKind) => boolean;
  onUpdateInsertDrag: (
    gestureId: string,
    kind: ElementKind,
    phase: 'move' | 'drop' | 'cancel',
    clientX: number,
    clientY: number
  ) => boolean;
  onFinishInsertDrag: (gestureId: string) => void;
  onEnableEdit: () => void;
}

const GROUP_ORDER = [
  'Structure',
  'Text',
  'Links & buttons',
  'Lists',
  'Media',
  'Forms',
  'Tables',
  'Interactive',
  'Semantic & Inline',
  'Document',
  'Other',
];
type AddItem = (typeof ELEMENT_KINDS)[number] | (typeof ASTRO_ELEMENT_KINDS)[number];
const CATEGORY_BY_KIND: Partial<Record<ElementKind, string>> = {
  div: 'Structure',
  section: 'Structure',
  main: 'Structure',
  header: 'Structure',
  footer: 'Structure',
  nav: 'Structure',
  aside: 'Structure',
  article: 'Structure',
  search: 'Structure',
  hgroup: 'Structure',
  h1: 'Text',
  h2: 'Text',
  h3: 'Text',
  h4: 'Text',
  h5: 'Text',
  h6: 'Text',
  p: 'Text',
  span: 'Text',
  blockquote: 'Text',
  pre: 'Text',
  code: 'Text',
  hr: 'Text',
  br: 'Text',
  wbr: 'Text',
  a: 'Links & buttons',
  button: 'Links & buttons',
  ul: 'Lists',
  ol: 'Lists',
  li: 'Lists',
  dl: 'Lists',
  dt: 'Lists',
  dd: 'Lists',
  menu: 'Lists',
  img: 'Media',
  picture: 'Media',
  source: 'Media',
  video: 'Media',
  audio: 'Media',
  track: 'Media',
  svg: 'Media',
  circle: 'Media',
  path: 'Media',
  canvas: 'Media',
  iframe: 'Media',
  embed: 'Media',
  object: 'Media',
  figure: 'Media',
  figcaption: 'Media',
  map: 'Media',
  area: 'Media',
  form: 'Forms',
  input: 'Forms',
  textarea: 'Forms',
  select: 'Forms',
  option: 'Forms',
  optgroup: 'Forms',
  label: 'Forms',
  fieldset: 'Forms',
  legend: 'Forms',
  datalist: 'Forms',
  output: 'Forms',
  progress: 'Forms',
  meter: 'Forms',
  table: 'Tables',
  caption: 'Tables',
  colgroup: 'Tables',
  col: 'Tables',
  thead: 'Tables',
  tbody: 'Tables',
  tfoot: 'Tables',
  tr: 'Tables',
  th: 'Tables',
  td: 'Tables',
  details: 'Interactive',
  summary: 'Interactive',
  dialog: 'Interactive',
  template: 'Interactive',
  abbr: 'Semantic & Inline',
  address: 'Semantic & Inline',
  b: 'Semantic & Inline',
  strong: 'Semantic & Inline',
  i: 'Semantic & Inline',
  em: 'Semantic & Inline',
  u: 'Semantic & Inline',
  s: 'Semantic & Inline',
  small: 'Semantic & Inline',
  mark: 'Semantic & Inline',
  cite: 'Semantic & Inline',
  dfn: 'Semantic & Inline',
  time: 'Semantic & Inline',
  data: 'Semantic & Inline',
  del: 'Semantic & Inline',
  ins: 'Semantic & Inline',
  kbd: 'Semantic & Inline',
  samp: 'Semantic & Inline',
  var: 'Semantic & Inline',
  sub: 'Semantic & Inline',
  sup: 'Semantic & Inline',
  bdi: 'Semantic & Inline',
  bdo: 'Semantic & Inline',
  ruby: 'Semantic & Inline',
  rt: 'Semantic & Inline',
  rp: 'Semantic & Inline',
  html: 'Document',
  head: 'Document',
  body: 'Document',
  title: 'Document',
  meta: 'Document',
  link: 'Document',
  base: 'Document',
  style: 'Document',
  script: 'Document',
  noscript: 'Document',
};
const HTML_GROUPS = (() => {
  const grouped = new Map<string, typeof ELEMENT_KINDS>();
  for (const item of ELEMENT_KINDS.filter(({ kind }) => !kind.startsWith('astro-'))) {
    const category = CATEGORY_BY_KIND[item.kind] ?? 'Other';
    grouped.set(category, [...(grouped.get(category) ?? []), item]);
  }
  return [...grouped.entries()].sort(
    ([left], [right]) => GROUP_ORDER.indexOf(left) - GROUP_ORDER.indexOf(right)
  );
})();
const ASTRO_GROUPS = [
  ['Logic', ['astro-loop', 'astro-conditional']],
  ['Composition', ['astro-fragment', 'astro-expression']],
] as const;
const GROUP_NAMES = [
  ...HTML_GROUPS.map(([label]) => label),
  ...ASTRO_GROUPS.map(([label]) => `astro-${label}`),
];

function matchesElementSearch({ kind, label }: AddItem, query: string): boolean {
  return kind.includes(query) || label.toLowerCase().includes(query);
}

const FLOATING_SIZE = { width: 300, height: 620 };
let gestureSequence = 0;

function nextGestureId(): string {
  const nonce =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  gestureSequence += 1;
  return `add-${nonce}-${gestureSequence}`;
}

/** The Add panel follows the workspace rail and the same source insert path as InsertMenu. */
export function AddPanel({
  dock,
  docked,
  visible,
  editorSupported,
  editModeActive,
  busy,
  projectType,
  selection,
  onToggleDocked,
  onClose,
  onInsert,
  onToast,
  onBeginInsertDrag,
  onUpdateInsertDrag,
  onFinishInsertDrag,
  onEnableEdit,
}: Props) {
  const pointerGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    clientX: number;
    clientY: number;
    gestureId: string;
    kind: ElementKind;
    dragging: boolean;
  } | null>(null);
  const dragOverlayRef = useRef<HTMLDivElement>(null);
  const draggedCardRef = useRef(false);
  const [activeDragKind, setActiveDragKind] = useState<ElementKind | null>(null);
  const [search, setSearch] = useState('');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(GROUP_NAMES.map((name) => [name, true]))
  );
  const query = search.trim().toLowerCase();
  const changeSearch = (value: string) => {
    const nextQuery = value.trim().toLowerCase();
    const matchingHtmlGroups = HTML_GROUPS.filter(([, items]) =>
      items.some((item) => matchesElementSearch(item, nextQuery))
    ).map(([label]) => label);
    const matchingAstroGroups =
      projectType === 'astro'
        ? ASTRO_GROUPS.filter(([, kinds]) =>
            kinds.some((kind) => {
              const item = ASTRO_ELEMENT_KINDS.find((entry) => entry.kind === kind);
              return item ? matchesElementSearch(item, nextQuery) : false;
            })
          ).map(([label]) => `astro-${label}`)
        : [];
    setExpandedGroups((groups) => ({
      ...groups,
      ...Object.fromEntries(
        [...matchingHtmlGroups, ...matchingAstroGroups].map((name) => [name, true])
      ),
    }));
    setSearch(value);
  };
  const htmlGroups = HTML_GROUPS.map(([label, items]) => ({
    label,
    items: items.filter((item) => matchesElementSearch(item, query)),
  })).filter(({ items }) => items.length > 0);
  const astroGroups =
    projectType === 'astro'
      ? ASTRO_GROUPS.map(([label, kinds]) => ({
          label,
          items: kinds
            .map((kind) => ASTRO_ELEMENT_KINDS.find((item) => item.kind === kind))
            .filter((item): item is (typeof ASTRO_ELEMENT_KINDS)[number] => Boolean(item))
            .filter((item) => matchesElementSearch(item, query)),
        })).filter(({ items }) => items.length > 0)
      : [];
  const htmlGroupNames = HTML_GROUPS.map(([label]) => label);
  const astroGroupNames = ASTRO_GROUPS.map(([label]) => `astro-${label}`);
  const allHtmlExpanded = htmlGroupNames.every((name) => expandedGroups[name]);
  const allAstroExpanded = astroGroupNames.every((name) => expandedGroups[name]);
  const hasHtmlExpandedGroups = htmlGroupNames.some((name) => expandedGroups[name]);
  const hasAstroExpandedGroups = astroGroupNames.some((name) => expandedGroups[name]);
  const visibleGroupCount = htmlGroups.length + astroGroups.length;
  const setGroupSet = useCallback((names: string[], expanded: boolean) => {
    setExpandedGroups((groups) => ({
      ...groups,
      ...Object.fromEntries(names.map((name) => [name, expanded])),
    }));
  }, []);
  const toggleGroupSet = (names: string[], hasExpanded: boolean) =>
    setGroupSet(names, !hasExpanded);
  useCommands(() => {
    if (!editorSupported || visibleGroupCount === 0) return [];
    return [
      {
        id: 'add.expandAll',
        title: 'Expand all Add panel sections',
        category: 'project' as const,
        keywords: ['add', 'elements', 'expand', 'open', 'all'],
        when: ({ kind }: PaletteCtx) =>
          kind === 'project' &&
          (!allHtmlExpanded || (projectType === 'astro' && !allAstroExpanded)),
        run: () => {
          setGroupSet(htmlGroupNames, true);
          setGroupSet(astroGroupNames, true);
        },
      },
      {
        id: 'add.collapseAll',
        title: 'Collapse all Add panel sections',
        category: 'project' as const,
        keywords: ['add', 'elements', 'collapse', 'close', 'all'],
        when: ({ kind }: PaletteCtx) =>
          kind === 'project' && (hasHtmlExpandedGroups || hasAstroExpandedGroups),
        run: () => {
          setGroupSet(htmlGroupNames, false);
          setGroupSet(astroGroupNames, false);
        },
      },
    ];
  }, [
    allHtmlExpanded,
    allAstroExpanded,
    editorSupported,
    hasHtmlExpandedGroups,
    hasAstroExpandedGroups,
    htmlGroupNames,
    astroGroupNames,
    projectType,
    setGroupSet,
    visibleGroupCount,
  ]);
  const canUsePalette = editorSupported && editModeActive && !busy;
  const insertClick = (kind: ElementKind) => {
    if (!editorSupported) {
      onToast('Element insertion is unavailable for this project.', 'info');
      return;
    }
    if (!editModeActive) {
      onToast('Turn on Edit mode to add an element.', 'info');
      return;
    }
    if (!selection) {
      onToast('Select an element first, or drag an item onto the preview.', 'info');
      return;
    }
    if (
      kind === 'source' &&
      (['audio', 'video'].includes(selection.tagName) ||
        ['audio', 'video'].includes(selection.parentTagName ?? ''))
    ) {
      onToast('Source elements can only be added to a picture element.', 'info');
      return;
    }
    const pictureSourceOnFallback =
      kind === 'source' && selection.tagName === 'img' && selection.parentTagName === 'picture';
    const position = pictureSourceOnFallback
      ? 'before'
      : VOID_ELEMENTS.has(selection.tagName) || SVG_SHAPE_ELEMENTS.has(selection.tagName)
        ? 'after'
        : kind === 'li' && selection.tagName === 'li'
          ? 'after'
          : kind === 'summary' && selection.tagName === 'summary'
            ? 'after'
            : 'inside';
    void onInsert(position, kind);
  };

  const dispatchTreePointer = useCallback(
    (
      phase: 'start' | 'move' | 'drop' | 'cancel',
      gesture: NonNullable<typeof pointerGestureRef.current>
    ) => {
      window.dispatchEvent(
        new CustomEvent('ss:add-panel-pointer-drag', {
          detail: {
            phase,
            gestureId: gesture.gestureId,
            kind: gesture.kind,
            clientX: gesture.clientX,
            clientY: gesture.clientY,
          },
        })
      );
    },
    []
  );

  const startPointerGesture = (event: ReactPointerEvent<HTMLButtonElement>, kind: ElementKind) => {
    if (!canUsePalette || event.button !== 0 || pointerGestureRef.current) return;
    const gesture = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      clientX: event.clientX,
      clientY: event.clientY,
      gestureId: nextGestureId(),
      kind,
      dragging: false,
    };
    pointerGestureRef.current = gesture;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // The host overlay added at activation is a fallback when capture is unavailable.
    }
  };

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const gesture = pointerGestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      gesture.clientX = event.clientX;
      gesture.clientY = event.clientY;
      if (!gesture.dragging) {
        if (Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < 5) return;
        if (!onBeginInsertDrag(gesture.gestureId, gesture.kind)) {
          pointerGestureRef.current = null;
          return;
        }
        gesture.dragging = true;
        draggedCardRef.current = true;
        setActiveDragKind(gesture.kind);
        dispatchTreePointer('start', gesture);
      }
      event.preventDefault();
      const overlay = dragOverlayRef.current;
      if (overlay) {
        overlay.style.left = `${event.clientX + 12}px`;
        overlay.style.top = `${event.clientY + 12}px`;
      }
      onUpdateInsertDrag(gesture.gestureId, gesture.kind, 'move', event.clientX, event.clientY);
      dispatchTreePointer('move', gesture);
    };

    const finish = (
      event: Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>,
      cancelled: boolean
    ) => {
      const gesture = pointerGestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      pointerGestureRef.current = null;
      if (!gesture.dragging) return;
      gesture.clientX = event.clientX;
      gesture.clientY = event.clientY;
      const phase = cancelled ? 'cancel' : 'drop';
      onUpdateInsertDrag(gesture.gestureId, gesture.kind, phase, event.clientX, event.clientY);
      dispatchTreePointer(phase, gesture);
      onFinishInsertDrag(gesture.gestureId);
      setActiveDragKind(null);
      window.setTimeout(() => {
        draggedCardRef.current = false;
      }, 0);
    };

    const onMove = (event: PointerEvent) => move(event);
    const onUp = (event: PointerEvent) => finish(event, false);
    const onCancel = (event: PointerEvent) => finish(event, true);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        const gesture = pointerGestureRef.current;
        if (!gesture) return;
        finish(
          {
            pointerId: gesture.pointerId,
            clientX: gesture.clientX,
            clientY: gesture.clientY,
          },
          true
        );
      }
    };
    const onBlur = () => {
      const gesture = pointerGestureRef.current;
      if (!gesture) return;
      finish(
        {
          pointerId: gesture.pointerId,
          clientX: gesture.clientX,
          clientY: gesture.clientY,
        },
        true
      );
    };

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
      const gesture = pointerGestureRef.current;
      pointerGestureRef.current = null;
      if (gesture?.dragging) {
        onUpdateInsertDrag(
          gesture.gestureId,
          gesture.kind,
          'cancel',
          gesture.clientX,
          gesture.clientY
        );
        dispatchTreePointer('cancel', gesture);
        onFinishInsertDrag(gesture.gestureId);
      }
    };
  }, [dispatchTreePointer, onBeginInsertDrag, onFinishInsertDrag, onUpdateInsertDrag]);

  const renderCard = ({ kind, label }: AddItem) => (
    <Button
      variant="ghost"
      width="fill"
      key={kind}
      className="ss-add-panel__card"
      draggable={false}
      disabled={!canUsePalette}
      aria-label={`${label}, drag onto Preview or Elements tree, or press Enter to insert`}
      title={`Drag ${label} onto Preview or Elements tree, or press Enter to insert`}
      onPointerDown={(event) => startPointerGesture(event, kind)}
      onClick={() => {
        if (draggedCardRef.current) return;
        insertClick(kind);
      }}
    >
      <span className="ss-add-panel__icon" aria-hidden="true">
        {ELEMENT_ICONS[kind] ?? ELEMENT_ICONS.div}
      </span>
      <span className="ss-add-panel__label">{label}</span>
    </Button>
  );
  const activeItem = activeDragKind
    ? [...ELEMENT_KINDS, ...ASTRO_ELEMENT_KINDS].find((entry) => entry.kind === activeDragKind)
    : null;

  return (
    <>
      <DockablePanel
        dock={dock}
        docked={docked}
        visible={visible}
        ariaLabel="Add panel"
        positionKey="addPanelFloatingPosition"
        sizeKey="addPanelFloatingSize"
        floatingSize={FLOATING_SIZE}
        minFloatingSize={{ width: 220, height: 260 }}
        initialPosition={() => ({ left: Math.max(24, window.innerWidth - 324), top: 96 })}
        surfaceClassName="dockable-panel__surface--preview"
      >
        <div
          className={`ss-edit-panel ss-add-panel ss-add-panel--dockable${docked ? ' ss-edit-panel--pinned' : ''}`}
        >
          <div className="ss-edit-panel__header" data-dockable-drag-handle>
            <span className="ss-edit-panel__title workspace-panel-title">Add</span>
            <span className="ss-edit-panel__header-actions">
              <ToggleButton
                variant="ghost"
                size="compact"
                className="button--icon-only panel-pin-toggle"
                onClick={onToggleDocked}
                title={docked ? 'Float over the workspace' : 'Dock in the workspace'}
                aria-label={docked ? 'Float Add panel' : 'Dock Add panel'}
                pressed={docked}
                leftIcon={<PinIcon size={13} />}
              />
              <IconButton
                variant="ghost"
                size="compact"
                onClick={onClose}
                title="Close Add panel"
                aria-label="Close Add panel"
                icon={<CloseIcon size={14} />}
              />
            </span>
          </div>
          {editorSupported && (
            <div className="ss-add-panel__search-wrap">
              <SearchField
                className="ss-add-panel__search"
                value={search}
                onChange={changeSearch}
                aria-label="Search elements"
                placeholder="Search elements…"
              />
            </div>
          )}
          <div className="ss-edit-panel__body ss-add-panel__body">
            {!editorSupported ? (
              <p className="ss-add-panel__status" role="status">
                Element insertion is unavailable for this project.
              </p>
            ) : (
              <>
                {!editModeActive && (
                  <>
                    <p className="ss-add-panel__status" role="status">
                      Turn on Edit mode to insert elements.
                    </p>
                    <Button variant="secondary" size="compact" onClick={onEnableEdit}>
                      Turn on Edit mode
                    </Button>
                  </>
                )}
                {htmlGroups.length > 0 && (
                  <div className="ss-add-panel__catalog-heading">
                    <h2 className="ss-add-panel__catalog-title">HTML</h2>
                    <IconButton
                      variant="ghost"
                      size="compact"
                      className="button--icon-only"
                      onClick={() => toggleGroupSet(htmlGroupNames, hasHtmlExpandedGroups)}
                      aria-label={
                        hasHtmlExpandedGroups
                          ? 'Collapse all HTML sections'
                          : 'Expand all HTML sections'
                      }
                      title={
                        hasHtmlExpandedGroups
                          ? 'Collapse all HTML sections'
                          : 'Expand all HTML sections'
                      }
                      icon={
                        hasHtmlExpandedGroups ? (
                          <ContractVerticalIcon size={14} />
                        ) : (
                          <ExpandVerticalIcon size={14} />
                        )
                      }
                    />
                  </div>
                )}
                {busy && (
                  <p className="ss-add-panel__status" role="status" aria-live="polite">
                    Adding element…
                  </p>
                )}
                {visibleGroupCount === 0 && (
                  <p className="ss-add-panel__status" role="status">
                    No matching elements.
                  </p>
                )}
                {htmlGroups.map(({ label, items }) => (
                  <PropSection
                    title={label}
                    defaultOpen
                    isOpen={expandedGroups[label] ?? true}
                    onOpenChange={(open) =>
                      setExpandedGroups((groups) => ({ ...groups, [label]: open }))
                    }
                    key={label}
                  >
                    <div className="ss-add-panel__grid">{items.map(renderCard)}</div>
                  </PropSection>
                ))}
                {projectType === 'astro' && astroGroups.length > 0 && (
                  <>
                    <div className="ss-add-panel__catalog-heading ss-add-panel__framework-heading">
                      <h2 className="ss-add-panel__catalog-title">Astro</h2>
                      <IconButton
                        variant="ghost"
                        size="compact"
                        className="button--icon-only"
                        onClick={() => toggleGroupSet(astroGroupNames, hasAstroExpandedGroups)}
                        aria-label={
                          hasAstroExpandedGroups
                            ? 'Collapse all Astro sections'
                            : 'Expand all Astro sections'
                        }
                        title={
                          hasAstroExpandedGroups
                            ? 'Collapse all Astro sections'
                            : 'Expand all Astro sections'
                        }
                        icon={
                          hasAstroExpandedGroups ? (
                            <ContractVerticalIcon size={14} />
                          ) : (
                            <ExpandVerticalIcon size={14} />
                          )
                        }
                      />
                    </div>
                    {astroGroups.map(({ label, items }) => (
                      <PropSection
                        title={label}
                        defaultOpen
                        isOpen={expandedGroups[`astro-${label}`] ?? true}
                        onOpenChange={(open) =>
                          setExpandedGroups((groups) => ({
                            ...groups,
                            [`astro-${label}`]: open,
                          }))
                        }
                        key={`astro-${label}`}
                      >
                        <div className="ss-add-panel__grid">{items.map(renderCard)}</div>
                      </PropSection>
                    ))}
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </DockablePanel>
      {createPortal(
        <div
          ref={dragOverlayRef}
          className="ss-add-drag-overlay"
          aria-hidden="true"
          data-testid="add-drag-overlay"
          style={{ display: activeItem ? 'flex' : 'none' }}
        >
          {activeItem && (
            <>
              <span className="ss-add-panel__icon">
                {ELEMENT_ICONS[activeItem.kind] ?? ELEMENT_ICONS.div}
              </span>
              <span className="ss-add-panel__label">{activeItem.label}</span>
            </>
          )}
        </div>,
        document.body
      )}
    </>
  );
}
