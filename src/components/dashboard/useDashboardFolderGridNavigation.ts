import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { folderGridItemKey } from '../../lib/project-grid-drag';
import type { ProjectGridItem } from './projectGridNavigation';

type GridRect = Pick<DOMRectReadOnly, 'left' | 'top'>;
type TransitionPhase = 'fading' | 'waiting' | 'revealing' | 'collapsing' | 'restoring';

interface NavigationTransition {
  id: number;
  kind: 'enter' | 'back';
  phase: TransitionPhase;
  folderId: string;
  sourceItems: ProjectGridItem[];
  anchorRect: GridRect;
  sourceHeight: number;
  scrollTop: number;
}

interface UseDashboardFolderGridNavigationOptions {
  viewMode: 'grid' | 'list';
  currentFolderId: string | null;
  folderContentsLoading: boolean;
  items: ProjectGridItem[];
  gridRef: RefObject<HTMLDivElement | null>;
  onOpenFolder: (folderId: string) => void;
  onNavigateUp: () => void;
  onNavigateRoot: () => void;
}

function readTransition(ref: { current: NavigationTransition | null }) {
  return ref.current;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function tokenDuration(element: HTMLElement, token: string): number {
  const value = window.getComputedStyle(element).getPropertyValue(token).trim();
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount)) return 0;
  return value.endsWith('ms') ? amount : value.endsWith('s') ? amount * 1000 : 0;
}

function findFolderElement(grid: HTMLElement | null, folderId: string): HTMLElement | null {
  if (!grid) return null;
  return (
    Array.from(grid.querySelectorAll<HTMLElement>('[data-project-grid-folder-id]')).find(
      (element) => element.dataset.projectGridFolderId === folderId
    ) ?? null
  );
}

function findItemElement(grid: HTMLElement, key: string): HTMLElement | null {
  return (
    Array.from(grid.querySelectorAll<HTMLElement>('[data-project-grid-key]')).find(
      (element) => element.dataset.projectGridKey === key
    ) ?? null
  );
}

function findScrollContainer(grid: HTMLElement): HTMLElement | null {
  for (
    let parent = grid.parentElement;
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

function animate(
  element: HTMLElement,
  keyframes: Keyframe[],
  duration: number,
  easing: string,
  keepEndFrame = false
): Promise<void> {
  if (prefersReducedMotion() || duration <= 0 || typeof element.animate !== 'function') {
    return Promise.resolve();
  }

  const animation = element.animate(keyframes, { duration, easing, fill: 'both' });
  return animation.finished
    .catch(() => undefined)
    .then(() => {
      if (!keepEndFrame) animation.cancel();
    });
}

function translateBetween(from: GridRect, to: GridRect): string {
  return `translate3d(${from.left - to.left}px, ${from.top - to.top}px, 0)`;
}

/** Coordinates the retained folder anchor and the grid's reversible transitions. */
export function useDashboardFolderGridNavigation({
  viewMode,
  currentFolderId,
  folderContentsLoading,
  items,
  gridRef,
  onOpenFolder,
  onNavigateUp,
  onNavigateRoot,
}: UseDashboardFolderGridNavigationOptions) {
  const [transitionState, setTransitionState] = useState<NavigationTransition | null>(null);
  const transitionRef = useRef<NavigationTransition | null>(null);
  const currentFolderIdRef = useRef(currentFolderId);
  const nextTransitionId = useRef(0);
  const startedAnimationId = useRef<number | null>(null);
  const pendingFocus = useRef<{ folderId: string; target: 'back' | 'open' } | null>(null);

  useLayoutEffect(() => {
    currentFolderIdRef.current = currentFolderId;
  }, [currentFolderId]);

  const updateTransition = useCallback((next: NavigationTransition | null) => {
    transitionRef.current = next;
    setTransitionState(next);
  }, []);

  const transition = useMemo(() => {
    if (!transitionState) return null;
    if (transitionState.kind === 'enter' && transitionState.phase === 'waiting') {
      if (currentFolderId !== transitionState.folderId) return null;
      if (!folderContentsLoading) return { ...transitionState, phase: 'revealing' as const };
    }
    if (
      transitionState.kind === 'back' &&
      transitionState.phase === 'waiting' &&
      currentFolderId !== transitionState.folderId &&
      !folderContentsLoading
    ) {
      return { ...transitionState, phase: 'restoring' as const };
    }
    return transitionState;
  }, [currentFolderId, folderContentsLoading, transitionState]);

  useEffect(
    () => () => {
      transitionRef.current = null;
    },
    []
  );

  useLayoutEffect(() => {
    transitionRef.current = transition;
    if (
      !transition &&
      transitionState?.kind === 'enter' &&
      transitionState.phase === 'waiting' &&
      currentFolderId !== transitionState.folderId
    ) {
      queueMicrotask(() => {
        if (!transitionRef.current) updateTransition(null);
      });
    }
  }, [currentFolderId, transition, transitionState, updateTransition]);

  useLayoutEffect(() => {
    if (transition || !pendingFocus.current) return;
    const { folderId, target } = pendingFocus.current;
    pendingFocus.current = null;
    const folder = findFolderElement(gridRef.current, folderId);
    const selector =
      target === 'back'
        ? '.project-table-folder-open, .folder-card-back-button'
        : '.project-table-folder-open, .folder-card-thumbnail';
    folder?.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true });
  }, [gridRef, transition]);

  const displayItems =
    transition?.kind === 'enter' &&
    (transition.phase === 'fading' || transition.phase === 'waiting')
      ? transition.sourceItems
      : transition?.kind === 'back' &&
          transition.phase === 'waiting' &&
          currentFolderId === transition.folderId
        ? transition.sourceItems
        : items;

  const openFolder = useCallback(
    async (folderId: string) => {
      if (transitionRef.current) return;
      const grid = gridRef.current;
      const anchor = findFolderElement(grid, folderId);
      if (!grid || !anchor) {
        onOpenFolder(folderId);
        return;
      }

      const anchorRect = anchor.getBoundingClientRect();
      const sourceHeight = grid.getBoundingClientRect().height;
      const scrollContainer = findScrollContainer(grid);
      const current: NavigationTransition = {
        id: ++nextTransitionId.current,
        kind: 'enter',
        phase: 'fading',
        folderId,
        sourceItems: items,
        anchorRect,
        sourceHeight,
        scrollTop: scrollContainer?.scrollTop ?? 0,
      };
      updateTransition(current);

      const duration = tokenDuration(grid, '--duration-standard');
      const easing =
        window.getComputedStyle(grid).getPropertyValue('--ease-standard').trim() || 'ease';
      const siblings = Array.from(
        grid.querySelectorAll<HTMLElement>('[data-project-grid-item]')
      ).filter((element) => element.dataset.projectGridKey !== folderGridItemKey(folderId));
      onOpenFolder(folderId);

      await Promise.all(
        siblings.map((element) => {
          const keyframes =
            viewMode === 'list'
              ? [
                  { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                  { opacity: 0, transform: 'translate3d(0, -4px, 0)' },
                ]
              : [
                  { opacity: 1, transform: 'scale(1)' },
                  { opacity: 0, transform: 'scale(0.97)' },
                ];
          return animate(element, keyframes, duration, easing);
        })
      );

      if (readTransition(transitionRef)?.id === current.id) {
        updateTransition({ ...current, phase: 'waiting' });
      }
    },
    [gridRef, items, onOpenFolder, updateTransition, viewMode]
  );

  const navigateTo = useCallback(
    async (destination: 'parent' | 'root') => {
      if (!currentFolderId) return;
      const pending = transitionRef.current;
      if (pending?.kind === 'enter' && pending.phase === 'waiting') {
        updateTransition(null);
        (destination === 'root' ? onNavigateRoot : onNavigateUp)();
        return;
      }
      if (pending) return;
      const grid = gridRef.current;
      const anchor = findFolderElement(grid, currentFolderId);
      if (!grid || !anchor) {
        (destination === 'root' ? onNavigateRoot : onNavigateUp)();
        return;
      }

      const anchorRect = anchor.getBoundingClientRect();
      const sourceHeight = grid.getBoundingClientRect().height;
      const scrollContainer = findScrollContainer(grid);
      const current: NavigationTransition = {
        id: ++nextTransitionId.current,
        kind: 'back',
        phase: 'collapsing',
        folderId: currentFolderId,
        sourceItems: items,
        anchorRect,
        sourceHeight,
        scrollTop: scrollContainer?.scrollTop ?? 0,
      };
      updateTransition(current);

      const duration = tokenDuration(grid, '--duration-standard');
      const easing =
        window.getComputedStyle(grid).getPropertyValue('--ease-standard').trim() || 'ease';
      const children = Array.from(
        grid.querySelectorAll<HTMLElement>('[data-project-grid-item]')
      ).filter((element) => element.dataset.projectGridKey !== folderGridItemKey(currentFolderId));
      await Promise.all(
        children.map((element) => {
          if (viewMode === 'list') {
            return animate(
              element,
              [
                { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                { opacity: 0, transform: 'translate3d(0, -4px, 0)' },
              ],
              duration,
              easing
            );
          }
          const rect = element.getBoundingClientRect();
          return animate(
            element,
            [
              { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
              { opacity: 0, transform: `${translateBetween(anchorRect, rect)} scale(0.55)` },
            ],
            duration,
            easing,
            true
          );
        })
      );

      if (
        transitionRef.current?.id === current.id &&
        currentFolderIdRef.current === current.folderId
      ) {
        updateTransition({ ...current, phase: 'waiting' });
        (destination === 'root' ? onNavigateRoot : onNavigateUp)();
      } else if (transitionRef.current?.id === current.id) {
        updateTransition(null);
      }
    },
    [currentFolderId, gridRef, items, onNavigateRoot, onNavigateUp, updateTransition, viewMode]
  );

  const navigateUp = useCallback(() => navigateTo('parent'), [navigateTo]);
  const navigateRoot = useCallback(() => navigateTo('root'), [navigateTo]);

  useLayoutEffect(() => {
    if (!transition || (transition.phase !== 'revealing' && transition.phase !== 'restoring')) {
      return;
    }
    if (startedAnimationId.current === transition.id) return;
    startedAnimationId.current = transition.id;

    const grid = gridRef.current;
    if (!grid) {
      transitionRef.current = null;
      queueMicrotask(() => {
        if (!transitionRef.current) updateTransition(null);
      });
      return;
    }

    const scrollContainer = findScrollContainer(grid);
    if (scrollContainer) scrollContainer.scrollTop = transition.scrollTop;
    const duration = tokenDuration(
      grid,
      viewMode === 'list' ? '--duration-standard' : '--duration-slow'
    );
    const easing =
      window.getComputedStyle(grid).getPropertyValue('--ease-standard').trim() || 'ease';
    const anchorKey = folderGridItemKey(transition.folderId);
    const targetAnchor = findItemElement(grid, anchorKey);
    const anchorDestination = targetAnchor?.getBoundingClientRect() ?? transition.anchorRect;
    const animations: Promise<void>[] = [];

    if (targetAnchor && transition.kind === 'enter') {
      animations.push(
        animate(
          targetAnchor,
          [
            { transform: translateBetween(transition.anchorRect, anchorDestination) },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          duration,
          easing
        )
      );
    }

    for (const item of items) {
      const element = findItemElement(grid, item.key);
      if (!element || (item.key === anchorKey && transition.kind === 'enter')) continue;
      const rect = element.getBoundingClientRect();
      if (viewMode === 'list') {
        animations.push(
          animate(
            element,
            [
              { opacity: 0, transform: 'translate3d(0, 4px, 0)' },
              { opacity: 1, transform: 'translate3d(0, 0, 0)' },
            ],
            duration,
            easing
          )
        );
        continue;
      }
      const fromTransform = translateBetween(transition.anchorRect, rect);
      const toTransform = 'translate3d(0, 0, 0)';
      animations.push(
        animate(
          element,
          [
            { opacity: 0, transform: `${fromTransform} scale(0.55)` },
            { opacity: 1, transform: `${toTransform} scale(1)` },
          ],
          duration,
          easing
        )
      );
    }

    const targetHeight = grid.getBoundingClientRect().height;
    if (Math.abs(targetHeight - transition.sourceHeight) > 1) {
      animations.push(
        animate(
          grid,
          [{ height: `${transition.sourceHeight}px` }, { height: `${targetHeight}px` }],
          duration,
          easing
        )
      );
    }

    void Promise.all(animations).then(() => {
      if (transitionRef.current?.id !== transition.id) return;
      pendingFocus.current = {
        folderId: transition.folderId,
        target: transition.kind === 'enter' ? 'back' : 'open',
      };
      updateTransition(null);
    });
  }, [gridRef, items, transition, updateTransition, viewMode]);

  const isAway = useCallback(
    (item: ProjectGridItem) => {
      if (!transition) return false;
      if (transition.kind === 'enter') {
        return (
          (transition.phase === 'fading' || transition.phase === 'waiting') &&
          item.key !== folderGridItemKey(transition.folderId)
        );
      }
      return (
        transition.phase === 'collapsing' && item.key !== folderGridItemKey(transition.folderId)
      );
    },
    [transition]
  );

  return {
    displayItems,
    isAway,
    isBusy: transition !== null,
    phase: transition?.phase ?? null,
    transitionFolderId: transition?.folderId ?? null,
    openFolder,
    navigateUp,
    navigateRoot,
  };
}
