/**
 * Pointer and keyboard sorting for the responsive project and folder grid.
 *
 * @module hooks/useProjectGridDrag
 */

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { logger } from '../lib/logger';
import {
  createProjectGridOrder,
  folderGridItemKey,
  projectGridEdgeAtPoint,
  moveProjectRelative,
  moveProjectToSlot,
  projectGridSlotAtPoint,
  projectListEdgeAtPoint,
  type GridEdgePlacement,
} from '../lib/project-grid-drag';

type DragMode = 'pointer' | 'keyboard';
type GridItemKind = 'project' | 'folder';
type Point = { x: number; y: number };
type RectSnapshot = Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>;

interface DragSession {
  path: string;
  scopeSignature: string;
  reorderCallback?: (orderedPaths: string[]) => void;
  name: string;
  kind: GridItemKind;
  listView: boolean;
  mode: DragMode;
  startOrder: string[];
  slots: { path: string; rect: RectSnapshot }[];
  sourceRect: RectSnapshot;
  captureTarget?: HTMLElement;
  scrollContainer?: HTMLElement | null;
  startScrollTop?: number;
  pointerId?: number;
  offsetX: number;
  offsetY: number;
  latestPoint: Point;
  targetProjectPath: string | null;
  targetFolderId: string | null;
  targetRoot: boolean;
  targetPlacement: GridEdgePlacement | null;
  pointerReleased?: boolean;
  bodyUserSelect?: string;
}

interface PointerCandidate {
  path: string;
  scopeSignature: string;
  reorderCallback?: (orderedPaths: string[]) => void;
  name: string;
  kind: GridItemKind;
  listView: boolean;
  pointerId: number;
  pointerType: string;
  start: Point;
  latestPoint: Point;
  source: HTMLElement;
  grid: HTMLElement;
  timer: number | null;
}

export interface UseProjectGridDragOptions {
  projectPaths: readonly string[];
  folders?: readonly { id: string; name: string }[];
  manualOrder?: readonly string[];
  canReorder: boolean;
  canDropIntoFolder: boolean;
  onReorderProjects?: (orderedPaths: string[]) => void;
  onDropProjectIntoFolder?: (projectPath: string, folderId: string) => Promise<void>;
  onDropProjectToRoot?: (projectPath: string) => Promise<void>;
  onMoveFolder?: (folderId: string, parentId: string | null) => Promise<void>;
}

export interface ProjectGridDragBinding {
  orderedPaths: string[];
  activePath: string | null;
  activeMode: DragMode | null;
  targetFolderId: string | null;
  targetRoot: boolean;
  canReorder: boolean;
  canDrag: boolean;
  announcement: string;
  gridRef: RefObject<HTMLDivElement | null>;
  onGridPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onGridClickCapture: (event: ReactMouseEvent<HTMLDivElement>) => void;
  onGridKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onGridDragStart: (event: ReactDragEvent<HTMLDivElement>) => void;
  onGridLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

const INTERACTIVE_DESCENDANT_SELECTOR =
  'button, a, input, select, textarea, [contenteditable="true"], [role="menuitem"], [role="option"], [role="switch"], [role="checkbox"]';
const LIST_DRAG_OPEN_SELECTOR = '.project-table-open';
const TOUCH_ACTIVATION_DELAY_MS = 250;
const PEN_ACTIVATION_DELAY_MS = 200;
const ACTIVATION_TOLERANCE = 5;
const MOUSE_ACTIVATION_DISTANCE = 4;

function sameOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((path, index) => path === right[index]);
}

function rectSnapshot(rect: DOMRect | DOMRectReadOnly): RectSnapshot {
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

function findScrollContainer(element: HTMLElement): HTMLElement | null {
  for (
    let parent = element.parentElement;
    parent && parent !== document.body;
    parent = parent.parentElement
  ) {
    const overflowY = window.getComputedStyle(parent).overflowY;
    if (/(auto|scroll|overlay)/.test(overflowY) && parent.scrollHeight > parent.clientHeight) {
      return parent;
    }
  }
  return null;
}

function isReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function parseCssTime(value: string): number {
  const trimmed = value.trim();
  if (trimmed.endsWith('ms')) return Number.parseFloat(trimmed) || 0;
  if (trimmed.endsWith('s')) return (Number.parseFloat(trimmed) || 0) * 1000;
  return 0;
}

function transitionDurationMs(element: HTMLElement): number {
  const styles = window.getComputedStyle(element);
  const durations = styles.transitionDuration.split(',').map(parseCssTime);
  const delays = styles.transitionDelay.split(',').map(parseCssTime);
  const count = Math.max(durations.length, delays.length);
  let maximum = 0;
  for (let index = 0; index < count; index += 1) {
    const duration = durations[index % durations.length] ?? 0;
    const delay = delays[index % delays.length] ?? 0;
    maximum = Math.max(maximum, duration + delay);
  }
  return maximum;
}

function waitForTransition(element: HTMLElement): Promise<void> {
  const duration = transitionDurationMs(element);
  if (duration <= 0) return Promise.resolve();

  return new Promise((resolve) => {
    let timeout = 0;
    const finish = () => {
      window.clearTimeout(timeout);
      element.removeEventListener('transitionend', onTransitionEnd);
      resolve();
    };
    const onTransitionEnd = (event: TransitionEvent) => {
      if (
        event.target === element &&
        (event.propertyName === 'transform' || event.propertyName === 'opacity')
      ) {
        finish();
      }
    };
    timeout = window.setTimeout(finish, duration + 50);
    element.addEventListener('transitionend', onTransitionEnd);
  });
}

function sanitizeOverlayCard(card: HTMLElement): HTMLElement {
  const clone = card.cloneNode(true) as HTMLElement;
  clone.setAttribute('aria-hidden', 'true');
  clone.setAttribute('data-project-grid-overlay-card', 'true');
  clone.removeAttribute('id');
  clone.querySelectorAll<HTMLElement>('[id]').forEach((element) => element.removeAttribute('id'));
  clone
    .querySelectorAll<HTMLElement>(
      'button, a, input, select, textarea, [tabindex], [contenteditable="true"]'
    )
    .forEach((element) => {
      element.setAttribute('tabindex', '-1');
      if (element instanceof HTMLButtonElement) element.disabled = true;
      if (element instanceof HTMLAnchorElement) element.removeAttribute('href');
    });
  clone.querySelectorAll<HTMLImageElement>('img').forEach((image) => {
    image.draggable = false;
  });
  return clone;
}

/**
 * Manages live project-grid order, a grabbed-card overlay, and folder targets.
 * @param options - Visible siblings, enabled actions, and persistence callbacks.
 * @returns Item and folder bindings for ProjectGridView.
 */
export function useProjectGridDrag({
  projectPaths,
  folders = [],
  manualOrder,
  canReorder,
  canDropIntoFolder,
  onReorderProjects,
  onDropProjectIntoFolder,
  onDropProjectToRoot,
  onMoveFolder,
}: UseProjectGridDragOptions): ProjectGridDragBinding {
  const initialOrder = createProjectGridOrder(
    folders.map((folder) => folder.id),
    projectPaths,
    manualOrder
  );
  const [orderedPaths, setOrderedPaths] = useState(initialOrder);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [activeMode, setActiveMode] = useState<DragMode | null>(null);
  const [targetFolderId, setTargetFolderId] = useState<string | null>(null);
  const [targetRoot, setTargetRoot] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const gridRef = useRef<HTMLDivElement | null>(null);
  const orderRef = useRef(initialOrder);
  const inputSignature = JSON.stringify([
    projectPaths,
    folders.map((folder) => folder.id),
    manualOrder ?? null,
  ]);
  const inputSignatureRef = useRef(inputSignature);
  const currentInputSignatureRef = useRef(inputSignature);
  currentInputSignatureRef.current = inputSignature;
  const visibleOrder =
    !activePath && inputSignatureRef.current !== inputSignature ? initialOrder : orderedPaths;
  const activeRef = useRef<DragSession | null>(null);
  const candidateRef = useRef<PointerCandidate | null>(null);
  const overlayHost = useRef<HTMLDivElement | null>(null);
  const pendingFlipRects = useRef<Map<string, RectSnapshot> | null>(null);
  const flipFrame = useRef<number | null>(null);
  const flippedElements = useRef<HTMLElement[]>([]);
  const pointerFrame = useRef<number | null>(null);
  const autoScrollFrame = useRef<number | null>(null);
  const pendingPointer = useRef<{ pointerId: number; point: Point } | null>(null);
  const suppressClickTimer = useRef<number | null>(null);
  const suppressClick = useRef(false);
  const suppressionReleaseHandler = useRef<((event: PointerEvent) => void) | null>(null);
  const onReorderRef = useRef(onReorderProjects);
  const onDropRef = useRef(onDropProjectIntoFolder);
  const onDropRootRef = useRef(onDropProjectToRoot);
  const onMoveFolderRef = useRef(onMoveFolder);
  const canReorderRef = useRef(canReorder);
  const canDropRef = useRef(canDropIntoFolder);
  const canMoveFolderRef = useRef(Boolean(onMoveFolder));
  const windowPointerHandlers = useRef({
    move: (_event: PointerEvent) => {},
    up: (_event: PointerEvent) => {},
    cancel: (_event: PointerEvent) => {},
    blur: (_event: FocusEvent) => {},
    keydown: (_event: KeyboardEvent) => {},
  });

  const getProjectElements = useCallback(() => {
    const elements = new Map<string, HTMLElement>();
    gridRef.current
      ?.querySelectorAll<HTMLElement>(
        '[data-project-grid-item][data-project-grid-key], [data-project-grid-item][data-project-grid-path]'
      )
      .forEach((element) => {
        const path = element.dataset.projectGridKey ?? element.dataset.projectGridPath;
        if (path) elements.set(path, element);
      });
    return elements;
  }, []);

  const getFolderElements = useCallback(() => {
    const elements = new Map<string, HTMLElement>();
    gridRef.current
      ?.querySelectorAll<HTMLElement>('[data-project-grid-folder][data-project-grid-folder-id]')
      .forEach((element) => {
        const folderId = element.dataset.projectGridFolderId;
        if (folderId) elements.set(folderId, element);
      });
    return elements;
  }, []);

  const clearFlips = useCallback(() => {
    if (flipFrame.current !== null) window.cancelAnimationFrame(flipFrame.current);
    flipFrame.current = null;
    flippedElements.current.forEach((element) => {
      delete element.dataset.projectGridFlipping;
      element.style.removeProperty('transition');
      element.style.removeProperty('transform');
    });
    flippedElements.current = [];
  }, []);

  const clearClickSuppression = useCallback(() => {
    if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
    suppressClickTimer.current = null;
    if (suppressionReleaseHandler.current) {
      window.removeEventListener('pointerup', suppressionReleaseHandler.current, true);
      window.removeEventListener('pointercancel', suppressionReleaseHandler.current, true);
      suppressionReleaseHandler.current = null;
    }
    suppressClick.current = false;
  }, []);

  const armClickSuppressionExpiry = useCallback(() => {
    if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
    if (suppressionReleaseHandler.current) {
      window.removeEventListener('pointerup', suppressionReleaseHandler.current, true);
      window.removeEventListener('pointercancel', suppressionReleaseHandler.current, true);
    }
    suppressionReleaseHandler.current = null;
    suppressClick.current = true;
    suppressClickTimer.current = window.setTimeout(() => {
      suppressClick.current = false;
      suppressClickTimer.current = null;
    }, 500);
  }, []);

  const deferClickSuppressionExpiry = useCallback(
    (pointerId: number) => {
      clearClickSuppression();
      suppressClick.current = true;
      const handleRelease = (event: PointerEvent) => {
        if (event.pointerId !== pointerId) return;
        window.removeEventListener('pointerup', handleRelease, true);
        window.removeEventListener('pointercancel', handleRelease, true);
        suppressionReleaseHandler.current = null;
        if (event.type === 'pointerup') armClickSuppressionExpiry();
        else clearClickSuppression();
      };
      suppressionReleaseHandler.current = handleRelease;
      window.addEventListener('pointerup', handleRelease, true);
      window.addEventListener('pointercancel', handleRelease, true);
    },
    [armClickSuppressionExpiry, clearClickSuppression]
  );

  useLayoutEffect(() => {
    onReorderRef.current = onReorderProjects;
    onDropRef.current = onDropProjectIntoFolder;
    onDropRootRef.current = onDropProjectToRoot;
    onMoveFolderRef.current = onMoveFolder;
    canReorderRef.current = canReorder;
    canDropRef.current = canDropIntoFolder;
    canMoveFolderRef.current = Boolean(onMoveFolder);
  }, [
    canDropIntoFolder,
    canReorder,
    onDropProjectIntoFolder,
    onDropProjectToRoot,
    onMoveFolder,
    onReorderProjects,
  ]);

  const dispatchWindowPointerMove = useCallback(
    (event: PointerEvent) => windowPointerHandlers.current.move(event),
    []
  );
  const dispatchWindowPointerUp = useCallback(
    (event: PointerEvent) => windowPointerHandlers.current.up(event),
    []
  );
  const dispatchWindowPointerCancel = useCallback(
    (event: PointerEvent) => windowPointerHandlers.current.cancel(event),
    []
  );
  const dispatchWindowBlur = useCallback((event: FocusEvent) => {
    if (event.target === window) windowPointerHandlers.current.blur(event);
  }, []);
  const dispatchWindowKeyDown = useCallback(
    (event: KeyboardEvent) => windowPointerHandlers.current.keydown(event),
    []
  );

  const readProjectRects = useCallback(() => {
    const rects = new Map<string, RectSnapshot>();
    getProjectElements().forEach((element, path) => {
      if (element.isConnected) rects.set(path, rectSnapshot(element.getBoundingClientRect()));
    });
    return rects;
  }, [getProjectElements]);

  const applyOrder = useCallback(
    (nextOrder: readonly string[]) => {
      const next = [...nextOrder];
      if (sameOrder(orderRef.current, next)) return;
      clearFlips();
      pendingFlipRects.current = readProjectRects();
      orderRef.current = next;
      setOrderedPaths(next);
    },
    [clearFlips, readProjectRects]
  );

  useLayoutEffect(() => {
    const before = pendingFlipRects.current;
    pendingFlipRects.current = null;
    if (!before || isReducedMotion()) return;

    const flipped: HTMLElement[] = [];
    const projectElements = getProjectElements();
    before.forEach((rect, path) => {
      const element = projectElements.get(path);
      if (!element?.isConnected) return;
      const next = element.getBoundingClientRect();
      const x = rect.left - next.left;
      const y = rect.top - next.top;
      if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5) return;
      element.dataset.projectGridFlipping = 'true';
      element.style.transition = 'none';
      element.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      element.getBoundingClientRect();
      flipped.push(element);
    });
    flippedElements.current = flipped;

    flipFrame.current = window.requestAnimationFrame(() => {
      clearFlips();
    });
  }, [clearFlips, getProjectElements, orderedPaths]);

  useLayoutEffect(() => {
    const host = document.createElement('div');
    host.className = 'project-grid-drag-overlay';
    host.setAttribute('aria-hidden', 'true');
    host.inert = true;
    host.hidden = true;
    document.body.append(host);
    overlayHost.current = host;
    return () => {
      host.remove();
      overlayHost.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const session = activeRef.current;
    const host = overlayHost.current;
    const source = session ? getProjectElements().get(session.path) : undefined;
    if (!session || session.mode !== 'pointer' || !host) {
      if (host) {
        host.replaceChildren();
        host.hidden = true;
        delete host.dataset.projectGridDragKind;
        delete host.dataset.projectGridDragView;
      }
      return;
    }
    const card = session.listView
      ? source
      : source?.querySelector<HTMLElement>(':scope > .project-card, :scope > .folder-card');
    if (!source || !card) return;
    host.hidden = false;
    host.replaceChildren(sanitizeOverlayCard(card));
    if (session.listView) host.dataset.projectGridDragView = 'list';
    else delete host.dataset.projectGridDragView;
    if ((session.targetFolderId || session.targetRoot) && session.kind === 'project') {
      host.dataset.projectGridOverFolder = 'true';
    } else {
      delete host.dataset.projectGridOverFolder;
    }
    host.dataset.projectGridDragKind = session.kind;
    host.style.width = `${session.sourceRect.width}px`;
    host.style.height = `${session.sourceRect.height}px`;
    host.dataset.projectGridDragPhase = 'dragging';
    host.style.transition = 'none';
    const scale =
      (session.targetFolderId || session.targetRoot) && session.kind === 'project' ? 0.5 : 1;
    host.style.setProperty(
      '--project-grid-drag-x',
      `${session.latestPoint.x - session.offsetX * scale}px`
    );
    host.style.setProperty(
      '--project-grid-drag-y',
      `${session.latestPoint.y - session.offsetY * scale}px`
    );
    host.style.setProperty('--project-grid-drag-scale-x', String(scale));
    host.style.setProperty('--project-grid-drag-scale-y', String(scale));
    host.style.setProperty('--project-grid-drag-opacity', '1');
  }, [activePath, getProjectElements]);

  const removePointerListeners = useCallback(() => {
    window.removeEventListener('pointermove', dispatchWindowPointerMove, true);
    window.removeEventListener('pointerup', dispatchWindowPointerUp, true);
    window.removeEventListener('pointercancel', dispatchWindowPointerCancel, true);
    window.removeEventListener('blur', dispatchWindowBlur);
    window.removeEventListener('keydown', dispatchWindowKeyDown, true);
    if (pointerFrame.current !== null) window.cancelAnimationFrame(pointerFrame.current);
    if (autoScrollFrame.current !== null) window.cancelAnimationFrame(autoScrollFrame.current);
    pointerFrame.current = null;
    autoScrollFrame.current = null;
    pendingPointer.current = null;
  }, [
    dispatchWindowBlur,
    dispatchWindowKeyDown,
    dispatchWindowPointerCancel,
    dispatchWindowPointerMove,
    dispatchWindowPointerUp,
  ]);

  const restoreBodySelection = useCallback((session: DragSession) => {
    if (session.bodyUserSelect !== undefined) {
      document.body.style.userSelect = session.bodyUserSelect;
      session.bodyUserSelect = undefined;
    }
  }, []);

  const stopSession = useCallback(
    (session: DragSession) => {
      if (activeRef.current !== session) return;
      activeRef.current = null;
      removePointerListeners();
      restoreBodySelection(session);
      if (session.pointerId !== undefined) {
        try {
          if (session.captureTarget?.hasPointerCapture(session.pointerId)) {
            session.captureTarget.releasePointerCapture(session.pointerId);
          }
        } catch {
          // Pointer capture is best-effort in test DOMs and unusual embedded views.
        }
      }
      setActivePath(null);
      setActiveMode(null);
      setTargetFolderId(null);
      setTargetRoot(false);
    },
    [removePointerListeners, restoreBodySelection]
  );

  const animateOverlayTo = useCallback(
    async (point: Point, scaleX: number, scaleY: number, opacity: number): Promise<void> => {
      const host = overlayHost.current;
      if (!host || isReducedMotion()) return;
      host.dataset.projectGridDragPhase = 'settling';
      host.style.removeProperty('transition');
      host.getBoundingClientRect();
      host.style.setProperty('--project-grid-drag-x', `${point.x}px`);
      host.style.setProperty('--project-grid-drag-y', `${point.y}px`);
      host.style.setProperty('--project-grid-drag-scale-x', String(scaleX));
      host.style.setProperty('--project-grid-drag-scale-y', String(scaleY));
      host.style.setProperty('--project-grid-drag-opacity', String(opacity));
      await waitForTransition(host);
    },
    []
  );

  const cancelActiveSession = useCallback(
    async (
      session: DragSession,
      message = `${session.name} move cancelled.`,
      waitForPointerRelease = true
    ): Promise<void> => {
      removePointerListeners();
      if (session.scopeSignature === currentInputSignatureRef.current) {
        applyOrder(session.startOrder);
      }
      setAnnouncement(message);
      if (waitForPointerRelease && !session.pointerReleased && session.pointerId !== undefined) {
        deferClickSuppressionExpiry(session.pointerId);
      }
      const host = overlayHost.current;
      if (host) delete host.dataset.projectGridOverFolder;
      await animateOverlayTo({ x: session.sourceRect.left, y: session.sourceRect.top }, 1, 1, 1);
      if (activeRef.current === session) stopSession(session);
    },
    [animateOverlayTo, applyOrder, deferClickSuppressionExpiry, removePointerListeners, stopSession]
  );

  useLayoutEffect(() => {
    if (inputSignatureRef.current === inputSignature) return;
    inputSignatureRef.current = inputSignature;
    const candidate = candidateRef.current;
    if (candidate) {
      if (candidate.timer !== null) window.clearTimeout(candidate.timer);
      candidateRef.current = null;
      removePointerListeners();
    }
    const session = activeRef.current;
    const isSettlingDrop =
      session?.pointerReleased && (session.targetFolderId !== null || session.targetRoot);
    if (session && !isSettlingDrop) {
      if (!session.pointerReleased && session.pointerId !== undefined) {
        deferClickSuppressionExpiry(session.pointerId);
      }
      stopSession(session);
    }
    const next = createProjectGridOrder(
      folders.map((folder) => folder.id),
      projectPaths,
      manualOrder
    );
    orderRef.current = next;
    pendingFlipRects.current = null;
    setOrderedPaths(next);
  }, [
    deferClickSuppressionExpiry,
    folders,
    inputSignature,
    manualOrder,
    projectPaths,
    removePointerListeners,
    stopSession,
  ]);

  const announceOrder = useCallback((session: DragSession) => {
    const index = orderRef.current.indexOf(session.path);
    setAnnouncement(`${session.name}, position ${index + 1} of ${orderRef.current.length}.`);
  }, []);

  const setOverlayAtPointer = useCallback((session: DragSession, point: Point) => {
    session.latestPoint = point;
    const host = overlayHost.current;
    if (!host || session.mode !== 'pointer') return;
    host.style.setProperty('--project-grid-drag-x', `${point.x - session.offsetX}px`);
    host.style.setProperty('--project-grid-drag-y', `${point.y - session.offsetY}px`);
  }, []);

  const findTarget = useCallback(
    (session: DragSession, point: Point) => {
      const scrollTop = session.scrollContainer?.scrollTop ?? window.scrollY;
      const scrollDelta = scrollTop - (session.startScrollTop ?? scrollTop);
      const slots = session.slots.map(({ path, rect }) => ({
        path,
        rect: { ...rect, top: rect.top - scrollDelta },
      }));

      if (session.kind === 'project' && onDropRootRef.current) {
        const anchor = gridRef.current?.querySelector<HTMLElement>(
          '[data-folder-grid-anchor="true"]'
        );
        const rect = anchor?.getBoundingClientRect();
        if (
          rect &&
          point.x >= rect.left &&
          point.x <= rect.right &&
          point.y >= rect.top &&
          point.y <= rect.bottom
        ) {
          return { folderId: null, root: true, projectPath: null, placement: null };
        }
      }

      for (const [folderId, element] of getFolderElements()) {
        if (!element.isConnected) continue;
        const rect = rectSnapshot(element.getBoundingClientRect());
        if (
          point.x < rect.left ||
          point.x > rect.left + rect.width ||
          point.y < rect.top ||
          point.y > rect.top + rect.height
        ) {
          continue;
        }

        const folderKey = folderGridItemKey(folderId);
        const originalSlot = slots.find((slot) => slot.path === folderKey);
        const edgeAtPoint = session.listView ? projectListEdgeAtPoint : projectGridEdgeAtPoint;
        const placement = originalSlot
          ? edgeAtPoint(originalSlot.rect, point)
          : edgeAtPoint(rect, point);
        if (placement && folderKey !== session.path) {
          return { folderId: null, root: false, projectPath: folderKey, placement };
        }

        const canNest =
          folderKey !== session.path &&
          !(session.listView ? projectListEdgeAtPoint : projectGridEdgeAtPoint)(rect, point) &&
          (session.kind === 'folder' ? canMoveFolderRef.current : canDropRef.current);
        if (canNest) return { folderId, root: false, projectPath: null, placement: null };
      }

      const grid = gridRef.current?.getBoundingClientRect();
      if (
        !grid ||
        point.x < grid.left ||
        point.x > grid.right ||
        point.y < grid.top ||
        point.y > grid.bottom
      ) {
        return { folderId: null, root: false, projectPath: null, placement: null };
      }

      const edgeAtPoint = session.listView ? projectListEdgeAtPoint : projectGridEdgeAtPoint;
      for (const slot of slots) {
        const placement = edgeAtPoint(slot.rect, point);
        if (placement && slot.path !== session.path) {
          return { folderId: null, root: false, projectPath: slot.path, placement };
        }
      }
      const slotIndex = projectGridSlotAtPoint(slots, point);
      const path = slotIndex === null ? null : slots[slotIndex]?.path;
      return {
        folderId: null,
        root: false,
        projectPath: path ?? null,
        placement: null,
      };
    },
    [getFolderElements]
  );

  const updatePointerProjection = useCallback(
    (session: DragSession, point: Point) => {
      setOverlayAtPointer(session, point);
      const target = findTarget(session, point);
      const folderChanged = session.targetFolderId !== target.folderId;
      const rootChanged = session.targetRoot !== target.root;
      const itemChanged =
        session.targetProjectPath !== target.projectPath ||
        session.targetPlacement !== target.placement;
      session.targetFolderId = target.folderId;
      session.targetRoot = target.root;
      session.targetProjectPath = target.projectPath;
      session.targetPlacement = target.placement;
      const host = overlayHost.current;
      if (host && session.kind === 'project') {
        if (target.folderId || target.root) host.dataset.projectGridOverFolder = 'true';
        else delete host.dataset.projectGridOverFolder;
        const scale = target.folderId || target.root ? 0.5 : 1;
        host.style.setProperty('--project-grid-drag-x', `${point.x - session.offsetX * scale}px`);
        host.style.setProperty('--project-grid-drag-y', `${point.y - session.offsetY * scale}px`);
        host.style.setProperty('--project-grid-drag-scale-x', String(scale));
        host.style.setProperty('--project-grid-drag-scale-y', String(scale));
      }
      if (folderChanged) {
        setTargetFolderId(target.folderId);
        if (target.folderId) {
          const folderName =
            getFolderElements().get(target.folderId)?.dataset.projectGridFolderName ?? 'folder';
          setAnnouncement(`Move ${session.name} into ${folderName}.`);
        }
      }
      if (rootChanged) {
        setTargetRoot(target.root);
        if (target.root) setAnnouncement(`Move ${session.name} to All Projects.`);
      }
      if (itemChanged) {
        if (target.projectPath && target.placement) {
          const targetName =
            getProjectElements().get(target.projectPath)?.dataset.projectGridName ?? 'item';
          setAnnouncement(`Move ${session.name} ${target.placement} ${targetName}.`);
        }
      }

      if (target.folderId || target.root) {
        if (session.scopeSignature === currentInputSignatureRef.current) {
          applyOrder(session.startOrder);
        }
        return;
      }
      if (!target.projectPath || !canReorderRef.current) {
        if (session.scopeSignature === currentInputSignatureRef.current) {
          applyOrder(session.startOrder);
        }
        return;
      }
      if (target.placement) {
        const next = moveProjectRelative(
          session.startOrder,
          session.path,
          target.projectPath,
          target.placement
        );
        if (!sameOrder(next, orderRef.current)) applyOrder(next);
        return;
      }
      const slotIndex = session.startOrder.indexOf(target.projectPath);
      const next = moveProjectToSlot(session.startOrder, session.path, slotIndex);
      if (!sameOrder(next, orderRef.current)) {
        applyOrder(next);
        announceOrder(session);
      }
    },
    [
      announceOrder,
      applyOrder,
      findTarget,
      getFolderElements,
      getProjectElements,
      setOverlayAtPointer,
    ]
  );

  const startAutoScroll = useCallback(
    (session: DragSession) => {
      if (autoScrollFrame.current !== null) return;
      const scroll = () => {
        autoScrollFrame.current = null;
        if (activeRef.current !== session || session.pointerReleased) return;

        const container = session.scrollContainer;
        const bounds = container?.getBoundingClientRect();
        const top = bounds?.top ?? 0;
        const bottom = bounds?.bottom ?? window.innerHeight;
        const edge = 48;
        const y = session.latestPoint.y;
        const direction = y < top + edge ? -1 : y > bottom - edge ? 1 : 0;
        if (!direction) return;

        const amount = Math.min(12, Math.ceil((edge - (direction < 0 ? y - top : bottom - y)) / 3));
        const scroller = container ?? document.scrollingElement;
        if (!scroller) return;
        const before = scroller.scrollTop;
        const maximum = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        scroller.scrollTop = Math.min(maximum, Math.max(0, before + direction * amount));
        const after = scroller.scrollTop;
        if (after === before) return;

        updatePointerProjection(session, session.latestPoint);
        autoScrollFrame.current = window.requestAnimationFrame(scroll);
      };
      autoScrollFrame.current = window.requestAnimationFrame(scroll);
    },
    [updatePointerProjection]
  );

  const settleProjectOrder = useCallback(
    async (session: DragSession) => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      if (activeRef.current !== session) return;
      const destination = getProjectElements().get(session.path)?.getBoundingClientRect();
      if (destination) {
        await animateOverlayTo(
          { x: destination.left, y: destination.top },
          destination.width / Math.max(session.sourceRect.width, 1),
          destination.height / Math.max(session.sourceRect.height, 1),
          1
        );
      }
      if (activeRef.current !== session) return;
      if (
        session.scopeSignature !== currentInputSignatureRef.current ||
        session.reorderCallback !== onReorderRef.current
      ) {
        stopSession(session);
        return;
      }
      try {
        session.reorderCallback?.([...orderRef.current]);
        setAnnouncement(
          `${session.name} moved to position ${orderRef.current.indexOf(session.path) + 1}.`
        );
      } catch (error) {
        logger.error('Failed to reorder dashboard projects', {
          error: error instanceof Error ? error.message : String(error),
        });
        applyOrder(session.startOrder);
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        await animateOverlayTo({ x: session.sourceRect.left, y: session.sourceRect.top }, 1, 1, 1);
        setAnnouncement(`Could not move ${session.name}. The original order was restored.`);
      }
      stopSession(session);
    },
    [animateOverlayTo, applyOrder, getProjectElements, stopSession]
  );

  const settleFolderDrop = useCallback(
    async (session: DragSession, folderId: string) => {
      const folderElements = getFolderElements();
      const folderName = folderElements.get(folderId)?.dataset.projectGridFolderName ?? 'folder';
      setAnnouncement(`Moving ${session.name} into ${folderName}.`);
      try {
        if (session.kind === 'folder') {
          const draggedFolderId = session.path.slice('folder:'.length);
          await onMoveFolderRef.current?.(draggedFolderId, folderId);
        } else {
          await onDropRef.current?.(session.path, folderId);
        }
      } catch (error) {
        logger.error(
          session.kind === 'folder'
            ? 'Failed to move dashboard folder into folder'
            : 'Failed to move dashboard project into folder',
          {
            item: session.path,
            folderId,
            error: error instanceof Error ? error.message : String(error),
          }
        );
        if (session.scopeSignature === currentInputSignatureRef.current) {
          applyOrder(session.startOrder);
        }
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        const host = overlayHost.current;
        if (host) delete host.dataset.projectGridOverFolder;
        await animateOverlayTo({ x: session.sourceRect.left, y: session.sourceRect.top }, 1, 1, 1);
        if (activeRef.current === session) {
          setAnnouncement(`Could not move ${session.name} into ${folderName}.`);
          stopSession(session);
        }
        return;
      }

      if (activeRef.current !== session) return;
      const destinationFolder = getFolderElements().get(folderId);
      const folderRect = destinationFolder?.getBoundingClientRect();
      if (session.kind === 'project' && destinationFolder) {
        const printsRect = destinationFolder
          .querySelector<HTMLElement>('.folder-card-prints')
          ?.getBoundingClientRect();
        const thumbnailRect = destinationFolder
          .querySelector<HTMLElement>('.folder-card-thumbnail')
          ?.getBoundingClientRect();
        const target = printsRect ?? thumbnailRect ?? folderRect;
        if (target) {
          const width = target.width * 0.72;
          const height = width * (10 / 16);
          const x = target.left + target.width / 2;
          const y = target.top + target.height * 0.12 + height / 2;
          await animateOverlayTo(
            { x: x - width / 2, y: y - height / 2 },
            width / Math.max(session.sourceRect.width, 1),
            height / Math.max(session.sourceRect.height, 1),
            0
          );
        }
      } else if (folderRect) {
        const scale = Math.min(
          folderRect.width / Math.max(session.sourceRect.width, 1),
          folderRect.height / Math.max(session.sourceRect.height, 1),
          0.16
        );
        const width = session.sourceRect.width * scale;
        const height = session.sourceRect.height * scale;
        await animateOverlayTo(
          {
            x: folderRect.left + (folderRect.width - width) / 2,
            y: folderRect.top + (folderRect.height - height) / 2,
          },
          scale,
          scale,
          0.35
        );
      }
      if (activeRef.current !== session) return;
      if (session.scopeSignature === currentInputSignatureRef.current) {
        applyOrder(session.startOrder.filter((path) => path !== session.path));
      }
      setAnnouncement(`${session.name} moved into ${folderName}.`);
      stopSession(session);
    },
    [animateOverlayTo, applyOrder, getFolderElements, stopSession]
  );

  const settleRootDrop = useCallback(
    async (session: DragSession) => {
      const anchor = gridRef.current?.querySelector<HTMLElement>(
        '[data-folder-grid-anchor="true"]'
      );
      const target = anchor
        ?.querySelector<HTMLElement>('.folder-card-thumbnail')
        ?.getBoundingClientRect();
      setAnnouncement(`Moving ${session.name} to All Projects.`);
      try {
        await onDropRootRef.current?.(session.path);
      } catch (error) {
        logger.error('Failed to move dashboard project to All Projects', {
          projectPath: session.path,
          error: error instanceof Error ? error.message : String(error),
        });
        if (session.scopeSignature === currentInputSignatureRef.current) {
          applyOrder(session.startOrder);
        }
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        await animateOverlayTo({ x: session.sourceRect.left, y: session.sourceRect.top }, 1, 1, 1);
        if (activeRef.current === session) {
          setAnnouncement(`Could not move ${session.name} to All Projects.`);
          stopSession(session);
        }
        return;
      }
      if (activeRef.current !== session) return;
      if (target) {
        const width = target.width * 0.72;
        const height = width * (10 / 16);
        await animateOverlayTo(
          { x: target.left + target.width * 0.14, y: target.top + target.height * 0.12 },
          width / Math.max(session.sourceRect.width, 1),
          height / Math.max(session.sourceRect.height, 1),
          0
        );
      }
      if (activeRef.current !== session) return;
      if (session.scopeSignature === currentInputSignatureRef.current) {
        applyOrder(session.startOrder.filter((path) => path !== session.path));
      }
      setAnnouncement(`${session.name} moved to All Projects.`);
      stopSession(session);
    },
    [animateOverlayTo, applyOrder, stopSession]
  );

  const clearCandidate = useCallback(() => {
    const candidate = candidateRef.current;
    if (candidate?.timer !== null && candidate?.timer !== undefined) {
      window.clearTimeout(candidate.timer);
    }
    candidateRef.current = null;
    removePointerListeners();
  }, [removePointerListeners]);

  const activatePointerCandidate = useCallback(
    (candidate: PointerCandidate) => {
      if (candidateRef.current !== candidate || activeRef.current) return;
      if (candidate.timer !== null) window.clearTimeout(candidate.timer);
      candidateRef.current = null;
      clearFlips();
      const rect = candidate.source.getBoundingClientRect();
      const point = candidate.latestPoint;
      const startOrder = [...orderRef.current];
      const projectElements = getProjectElements();
      const scrollContainer = findScrollContainer(candidate.grid);
      const session: DragSession = {
        path: candidate.path,
        scopeSignature: candidate.scopeSignature,
        reorderCallback: candidate.reorderCallback,
        name: candidate.name,
        kind: candidate.kind,
        listView: candidate.listView,
        mode: 'pointer',
        startOrder,
        slots: startOrder.flatMap((path) => {
          const element = projectElements.get(path);
          return element?.isConnected
            ? [{ path, rect: rectSnapshot(element.getBoundingClientRect()) }]
            : [];
        }),
        sourceRect: rectSnapshot(rect),
        captureTarget: candidate.grid,
        scrollContainer,
        startScrollTop: scrollContainer?.scrollTop ?? window.scrollY,
        pointerId: candidate.pointerId,
        offsetX: candidate.start.x - rect.left,
        offsetY: candidate.start.y - rect.top,
        latestPoint: point,
        targetProjectPath: null,
        targetFolderId: null,
        targetRoot: false,
        targetPlacement: null,
      };
      session.bodyUserSelect = document.body.style.userSelect;
      document.body.style.userSelect = 'none';
      activeRef.current = session;
      setActivePath(session.path);
      setActiveMode('pointer');
      setAnnouncement(`${session.name} picked up.`);
      suppressClick.current = true;
      if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
      try {
        candidate.grid.setPointerCapture(candidate.pointerId);
      } catch {
        // Pointer capture is best-effort in test DOMs and unusual embedded views.
      }
      updatePointerProjection(session, point);
      startAutoScroll(session);
    },
    [clearFlips, getProjectElements, startAutoScroll, updatePointerProjection]
  );

  function handleWindowPointerMove(event: PointerEvent): void {
    const candidate = candidateRef.current;
    if (candidate && candidate.pointerId === event.pointerId) {
      const point = { x: event.clientX, y: event.clientY };
      candidate.latestPoint = point;
      const distance = Math.hypot(point.x - candidate.start.x, point.y - candidate.start.y);
      if (candidate.pointerType === 'touch' || candidate.pointerType === 'pen') {
        if (distance > ACTIVATION_TOLERANCE) clearCandidate();
        return;
      }
      if (distance >= MOUSE_ACTIVATION_DISTANCE) activatePointerCandidate(candidate);
      return;
    }
    const session = activeRef.current;
    if (!session || session.mode !== 'pointer' || session.pointerId !== event.pointerId) return;
    if (event.cancelable) event.preventDefault();
    pendingPointer.current = {
      pointerId: event.pointerId,
      point: { x: event.clientX, y: event.clientY },
    };
    if (pointerFrame.current === null) {
      pointerFrame.current = window.requestAnimationFrame(() => {
        pointerFrame.current = null;
        const pending = pendingPointer.current;
        pendingPointer.current = null;
        const current = activeRef.current;
        if (pending && current?.mode === 'pointer' && current.pointerId === pending.pointerId) {
          updatePointerProjection(current, pending.point);
          startAutoScroll(current);
        }
      });
    }
  }

  function handleWindowPointerUp(event: PointerEvent): void {
    const candidate = candidateRef.current;
    if (candidate && candidate.pointerId === event.pointerId) {
      clearCandidate();
      return;
    }
    const session = activeRef.current;
    if (!session || session.mode !== 'pointer' || session.pointerId !== event.pointerId) return;
    if (pointerFrame.current !== null) window.cancelAnimationFrame(pointerFrame.current);
    pointerFrame.current = null;
    pendingPointer.current = null;
    updatePointerProjection(session, { x: event.clientX, y: event.clientY });
    session.pointerReleased = true;
    armClickSuppressionExpiry();
    restoreBodySelection(session);
    const grid = gridRef.current?.getBoundingClientRect();
    const insideGrid = Boolean(
      grid &&
      event.clientX >= grid.left &&
      event.clientX <= grid.right &&
      event.clientY >= grid.top &&
      event.clientY <= grid.bottom
    );
    removePointerListeners();
    if (!insideGrid) {
      void cancelActiveSession(session);
      return;
    }
    const hasFolderMove = session.kind === 'folder' ? canMoveFolderRef.current : canDropRef.current;
    const hasFolderCallback =
      session.kind === 'folder' ? onMoveFolderRef.current : onDropRef.current;
    if (session.kind === 'project' && session.targetRoot && onDropRootRef.current) {
      void settleRootDrop(session);
      return;
    }
    if (session.targetFolderId && hasFolderMove && hasFolderCallback) {
      void settleFolderDrop(session, session.targetFolderId);
      return;
    }
    if (
      canReorderRef.current &&
      onReorderRef.current &&
      !sameOrder(session.startOrder, orderRef.current) &&
      session.targetProjectPath
    ) {
      void settleProjectOrder(session);
      return;
    }
    void cancelActiveSession(session);
  }

  function handleWindowPointerCancel(event: PointerEvent): void {
    const candidate = candidateRef.current;
    if (candidate && candidate.pointerId === event.pointerId) {
      clearCandidate();
      return;
    }
    const session = activeRef.current;
    if (
      session?.mode === 'pointer' &&
      !session.pointerReleased &&
      session.pointerId === event.pointerId
    ) {
      void cancelActiveSession(session);
      clearClickSuppression();
    }
  }

  function handleWindowBlur(): void {
    const candidate = candidateRef.current;
    if (candidate) clearCandidate();
    const session = activeRef.current;
    if (session?.mode === 'pointer') {
      if (!session.pointerReleased) armClickSuppressionExpiry();
      void cancelActiveSession(session, undefined, false);
    }
  }

  function handleWindowKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    const session = activeRef.current;
    if (session?.mode !== 'pointer') return;
    event.preventDefault();
    void cancelActiveSession(session);
  }

  const handleGridLostPointerCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = activeRef.current;
      if (
        session?.mode === 'pointer' &&
        !session.pointerReleased &&
        session.pointerId === event.pointerId
      ) {
        void cancelActiveSession(session);
      }
    },
    [cancelActiveSession]
  );

  useLayoutEffect(() => {
    windowPointerHandlers.current = {
      move: handleWindowPointerMove,
      up: handleWindowPointerUp,
      cancel: handleWindowPointerCancel,
      blur: handleWindowBlur,
      keydown: handleWindowKeyDown,
    };
  });

  const installPointerListeners = useCallback(() => {
    window.addEventListener('pointermove', dispatchWindowPointerMove, true);
    window.addEventListener('pointerup', dispatchWindowPointerUp, true);
    window.addEventListener('pointercancel', dispatchWindowPointerCancel, true);
    window.addEventListener('blur', dispatchWindowBlur);
    window.addEventListener('keydown', dispatchWindowKeyDown, true);
  }, [
    dispatchWindowBlur,
    dispatchWindowKeyDown,
    dispatchWindowPointerCancel,
    dispatchWindowPointerMove,
    dispatchWindowPointerUp,
  ]);

  const beginPointerCandidate = useCallback(
    (
      event: ReactPointerEvent<HTMLDivElement>,
      path: string,
      name: string,
      kind: GridItemKind,
      source: HTMLElement
    ) => {
      if (
        activeRef.current ||
        candidateRef.current ||
        (!canReorderRef.current &&
          (kind === 'folder' ? !canMoveFolderRef.current : !canDropRef.current)) ||
        event.button !== 0 ||
        event.isPrimary === false
      ) {
        return;
      }
      const target = event.target;
      const listOpen = target instanceof Element && target.closest(LIST_DRAG_OPEN_SELECTOR);
      const listView = event.currentTarget.classList.contains('project-table');
      if (target instanceof Element && target.closest('label')) return;
      if (target instanceof Element && target.closest(INTERACTIVE_DESCENDANT_SELECTOR)) {
        if (!(listView && listOpen && source.contains(listOpen))) return;
      }

      const point = { x: event.clientX, y: event.clientY };
      const candidate: PointerCandidate = {
        path,
        scopeSignature: inputSignature,
        reorderCallback: onReorderRef.current,
        name,
        kind,
        listView,
        pointerId: event.pointerId,
        pointerType: event.pointerType || 'mouse',
        start: point,
        latestPoint: point,
        source,
        grid: event.currentTarget,
        timer: null,
      };
      candidateRef.current = candidate;
      installPointerListeners();
      if (candidate.pointerType === 'touch' || candidate.pointerType === 'pen') {
        candidate.timer = window.setTimeout(
          () => activatePointerCandidate(candidate),
          candidate.pointerType === 'touch' ? TOUCH_ACTIVATION_DELAY_MS : PEN_ACTIVATION_DELAY_MS
        );
      }
    },
    [activatePointerCandidate, inputSignature, installPointerListeners]
  );

  const beginKeyboardSession = useCallback(
    (path: string, name: string, kind: GridItemKind, source: HTMLElement) => {
      if (activeRef.current || candidateRef.current || !canReorderRef.current) return;
      const rect = source.getBoundingClientRect();
      const session: DragSession = {
        path,
        scopeSignature: inputSignature,
        reorderCallback: onReorderRef.current,
        name,
        kind,
        listView: source.closest('.project-table') !== null,
        mode: 'keyboard',
        startOrder: [...orderRef.current],
        slots: [],
        sourceRect: rectSnapshot(rect),
        offsetX: rect.width / 2,
        offsetY: rect.height / 2,
        latestPoint: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
        targetProjectPath: null,
        targetFolderId: null,
        targetRoot: false,
        targetPlacement: null,
      };
      activeRef.current = session;
      setActivePath(path);
      setActiveMode('keyboard');
      setAnnouncement(
        `${name} picked up. Use the arrow keys to move, then press Space or Enter to drop. Press Escape to cancel.`
      );
    },
    [inputSignature]
  );

  const moveKeyboardSession = useCallback(
    (session: DragSession, direction: 'backward' | 'forward') => {
      const projectElements = getProjectElements();
      const sourceRect = projectElements.get(session.path)?.getBoundingClientRect();
      const entries = [...projectElements.entries()]
        .filter(([path, element]) => path !== session.path && element.isConnected)
        .map(([path, element]) => ({ path, rect: element.getBoundingClientRect() }));
      let targetPath: string | null = null;
      if (sourceRect) {
        const candidates = entries
          .map((entry) => {
            const dx =
              entry.rect.left + entry.rect.width / 2 - (sourceRect.left + sourceRect.width / 2);
            const dy =
              entry.rect.top + entry.rect.height / 2 - (sourceRect.top + sourceRect.height / 2);
            const primary = direction === 'forward' ? dx + dy : -dx - dy;
            const cross = Math.abs(dx) + Math.abs(dy);
            return { ...entry, primary, cross };
          })
          .filter((entry) => entry.primary > 0)
          .sort((left, right) => left.cross - right.cross);
        targetPath = candidates[0]?.path ?? null;
      }
      if (!targetPath) {
        const index = orderRef.current.indexOf(session.path);
        targetPath = orderRef.current[index + (direction === 'forward' ? 1 : -1)] ?? null;
      }
      if (!targetPath) return;
      const next = moveProjectRelative(
        orderRef.current,
        session.path,
        targetPath,
        direction === 'forward' ? 'after' : 'before'
      );
      applyOrder(next);
      session.targetProjectPath = targetPath;
      announceOrder(session);
    },
    [announceOrder, applyOrder, getProjectElements]
  );

  const finishKeyboardSession = useCallback(
    (session: DragSession, cancel: boolean) => {
      if (cancel) {
        applyOrder(session.startOrder);
        setAnnouncement(`${session.name} move cancelled.`);
      } else if (
        session.scopeSignature === currentInputSignatureRef.current &&
        session.reorderCallback === onReorderRef.current &&
        !sameOrder(session.startOrder, orderRef.current) &&
        session.reorderCallback
      ) {
        try {
          session.reorderCallback([...orderRef.current]);
          setAnnouncement(
            `${session.name} moved to position ${orderRef.current.indexOf(session.path) + 1}.`
          );
        } catch (error) {
          logger.error('Failed to reorder dashboard projects', {
            error: error instanceof Error ? error.message : String(error),
          });
          applyOrder(session.startOrder);
          setAnnouncement(`Could not move ${session.name}. The original order was restored.`);
        }
      } else if (
        session.scopeSignature !== currentInputSignatureRef.current ||
        session.reorderCallback !== onReorderRef.current
      ) {
        setAnnouncement(`${session.name} move cancelled.`);
      }
      if (activeRef.current === session) {
        activeRef.current = null;
        setActivePath(null);
        setActiveMode(null);
        setTargetFolderId(null);
        setTargetRoot(false);
      }
    },
    [applyOrder]
  );

  const handleGridKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!(event.target instanceof HTMLElement)) return;
      const activeSession = activeRef.current;
      if (event.key === 'Escape' && activeSession?.mode === 'keyboard') {
        event.preventDefault();
        finishKeyboardSession(activeSession, true);
        return;
      }
      const item = event.target.closest<HTMLElement>('[data-project-grid-item]');
      if (!item || event.target !== item || !event.currentTarget.contains(item)) return;
      const path = item.dataset.projectGridKey ?? item.dataset.projectGridPath;
      const name = item.dataset.projectGridName;
      if (!path || !name) return;
      const kind: GridItemKind = item.dataset.projectGridKind === 'folder' ? 'folder' : 'project';
      const session = activeRef.current;
      if (session?.mode === 'keyboard' && session.path === path) {
        if (event.key === 'Escape') {
          event.preventDefault();
          void finishKeyboardSession(session, true);
        } else if (event.key === ' ' || event.key === 'Enter') {
          event.preventDefault();
          void finishKeyboardSession(session, false);
        } else if (['ArrowRight', 'ArrowDown'].includes(event.key)) {
          event.preventDefault();
          moveKeyboardSession(session, 'forward');
        } else if (['ArrowLeft', 'ArrowUp'].includes(event.key)) {
          event.preventDefault();
          moveKeyboardSession(session, 'backward');
        } else if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault();
          const destination = event.key === 'Home' ? 0 : orderRef.current.length - 1;
          const current = orderRef.current.indexOf(path);
          if (current >= 0 && current !== destination) {
            const next = [...orderRef.current];
            next.splice(current, 1);
            next.splice(destination, 0, path);
            applyOrder(next);
            announceOrder(session);
          }
        }
        return;
      }
      if ((event.key === ' ' || event.key === 'Enter') && canReorderRef.current) {
        event.preventDefault();
        beginKeyboardSession(path, name, kind, item);
      }
    },
    [announceOrder, applyOrder, beginKeyboardSession, finishKeyboardSession, moveKeyboardSession]
  );

  const handleGridPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!(event.target instanceof Element)) return;
      const item = event.target.closest<HTMLElement>('[data-project-grid-item]');
      if (!item || !event.currentTarget.contains(item)) return;
      const path = item.dataset.projectGridKey ?? item.dataset.projectGridPath;
      const name = item.dataset.projectGridName;
      const kind: GridItemKind = item.dataset.projectGridKind === 'folder' ? 'folder' : 'project';
      const canDragItem =
        canReorderRef.current ||
        (kind === 'folder' ? canMoveFolderRef.current : canDropRef.current);
      if (canDragItem && path && name) beginPointerCandidate(event, path, name, kind, item);
    },
    [beginPointerCandidate]
  );

  const handleGridClickCapture = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!suppressClick.current) return;
      event.preventDefault();
      event.stopPropagation();
      clearClickSuppression();
    },
    [clearClickSuppression]
  );

  const handleGridDragStart = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
  }, []);

  useLayoutEffect(
    () => () => {
      const candidate = candidateRef.current;
      if (candidate?.timer !== null && candidate?.timer !== undefined) {
        window.clearTimeout(candidate.timer);
      }
      const session = activeRef.current;
      candidateRef.current = null;
      activeRef.current = null;
      if (session) {
        restoreBodySelection(session);
        if (session.pointerId !== undefined) {
          try {
            if (session.captureTarget?.hasPointerCapture(session.pointerId)) {
              session.captureTarget.releasePointerCapture(session.pointerId);
            }
          } catch {
            // Pointer capture is best-effort in test DOMs and unusual embedded views.
          }
        }
      }
      removePointerListeners();
      clearFlips();
      clearClickSuppression();
    },
    [clearClickSuppression, clearFlips, removePointerListeners, restoreBodySelection]
  );

  return {
    orderedPaths: visibleOrder,
    activePath,
    activeMode,
    targetFolderId,
    targetRoot,
    canReorder,
    canDrag: canReorder || canDropIntoFolder || Boolean(onMoveFolder),
    announcement,
    gridRef,
    onGridPointerDown: handleGridPointerDown,
    onGridClickCapture: handleGridClickCapture,
    onGridKeyDown: handleGridKeyDown,
    onGridDragStart: handleGridDragStart,
    onGridLostPointerCapture: handleGridLostPointerCapture,
  };
}
