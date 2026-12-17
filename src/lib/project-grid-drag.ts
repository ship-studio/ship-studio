/** Pure helpers for ordering items in the responsive dashboard grid. */

type GridRect = Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>;

export type GridEdgePlacement = 'before' | 'after';

const FOLDER_KEY_PREFIX = 'folder:';

/** Stable key used for folder entries in the mixed manual order. */
export function folderGridItemKey(folderId: string): string {
  return `${FOLDER_KEY_PREFIX}${folderId}`;
}

/** Build a current mixed order while retaining older project-only manual orders. */
export function createProjectGridOrder(
  folderIds: readonly string[],
  projectPaths: readonly string[],
  manualOrder?: readonly string[]
): string[] {
  const folderKeys = folderIds.map(folderGridItemKey);
  const available = new Set([...folderKeys, ...projectPaths]);
  const ordered = (manualOrder ?? []).filter((key, index, order) => {
    return available.has(key) && order.indexOf(key) === index;
  });
  const included = new Set(ordered);

  return [
    ...folderKeys.filter((key) => !included.has(key)),
    ...ordered,
    ...projectPaths.filter((path) => !included.has(path)),
  ];
}

/** Return the nearest slot, preferring the slot directly under the pointer. */
export function projectGridSlotAtPoint(
  slots: readonly { rect: GridRect }[],
  point: { x: number; y: number }
): number | null {
  let closestIndex: number | null = null;
  let closestDistance = Number.POSITIVE_INFINITY;

  for (let index = 0; index < slots.length; index += 1) {
    const rect = slots[index].rect;
    if (
      point.x >= rect.left &&
      point.x <= rect.left + rect.width &&
      point.y >= rect.top &&
      point.y <= rect.top + rect.height
    ) {
      return index;
    }

    const distance = Math.hypot(
      point.x - (rect.left + rect.width / 2),
      point.y - (rect.top + rect.height / 2)
    );
    if (distance < closestDistance) {
      closestIndex = index;
      closestDistance = distance;
    }
  }

  return closestIndex;
}

/** Return an insertion side when the pointer is close to an item's edge. */
export function projectGridEdgeAtPoint(
  rect: GridRect,
  point: { x: number; y: number }
): GridEdgePlacement | null {
  if (
    point.x < rect.left ||
    point.x > rect.left + rect.width ||
    point.y < rect.top ||
    point.y > rect.top + rect.height ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null;
  }

  const edges: { placement: GridEdgePlacement; distance: number }[] = [
    { placement: 'before', distance: (point.x - rect.left) / rect.width },
    { placement: 'after', distance: (rect.left + rect.width - point.x) / rect.width },
    { placement: 'before', distance: (point.y - rect.top) / rect.height },
    { placement: 'after', distance: (rect.top + rect.height - point.y) / rect.height },
  ];
  const nearest = edges.reduce((best, edge) => (edge.distance < best.distance ? edge : best));
  return nearest.distance <= 0.22 ? nearest.placement : null;
}

/** Return a before/after insertion edge for a full-width list row. */
export function projectListEdgeAtPoint(
  rect: GridRect,
  point: { x: number; y: number }
): GridEdgePlacement | null {
  if (
    point.x < rect.left ||
    point.x > rect.left + rect.width ||
    point.y < rect.top ||
    point.y > rect.top + rect.height ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null;
  }

  const edgeSize = Math.min(rect.height * 0.22, 12);
  if (point.y <= rect.top + edgeSize) return 'before';
  if (point.y >= rect.top + rect.height - edgeSize) return 'after';
  return null;
}

/** Move a grid item into a slot in the original order captured at pickup. */
export function moveProjectToSlot(
  paths: readonly string[],
  activePath: string,
  slotIndex: number
): string[] {
  const activeIndex = paths.indexOf(activePath);
  if (activeIndex < 0 || slotIndex < 0 || slotIndex >= paths.length) return [...paths];

  const next = [...paths];
  next.splice(activeIndex, 1);
  next.splice(slotIndex, 0, activePath);
  return next;
}

/** Move one grid item before or after another grid item. */
export function moveProjectRelative(
  paths: readonly string[],
  activePath: string,
  targetPath: string,
  placement: 'before' | 'after'
): string[] {
  const activeIndex = paths.indexOf(activePath);
  const targetIndex = paths.indexOf(targetPath);
  if (activeIndex < 0 || targetIndex < 0 || activePath === targetPath) return [...paths];

  const next = [...paths];
  next.splice(activeIndex, 1);
  const targetAfterRemoval = next.indexOf(targetPath);
  next.splice(targetAfterRemoval + (placement === 'after' ? 1 : 0), 0, activePath);
  return next;
}
