import { describe, expect, it } from 'vitest';
import {
  createProjectGridOrder,
  folderGridItemKey,
  moveProjectRelative,
  moveProjectToSlot,
  projectGridEdgeAtPoint,
  projectGridSlotAtPoint,
  projectListEdgeAtPoint,
} from './project-grid-drag';

const rect = (left: number, top: number, width = 100, height = 100) =>
  ({ left, top, width, height }) as DOMRectReadOnly;

describe('project grid drag helpers', () => {
  it('builds a mixed order and places folders first when an older order has no folder keys', () => {
    expect(folderGridItemKey('design')).toBe('folder:design');
    expect(createProjectGridOrder(['design', 'archive'], ['/a', '/b'], ['/b', '/a'])).toEqual([
      'folder:design',
      'folder:archive',
      '/b',
      '/a',
    ]);
    expect(createProjectGridOrder(['design'], ['/a', '/b'], ['/b', 'folder:design', '/a'])).toEqual(
      ['/b', 'folder:design', '/a']
    );
  });

  it('moves a project into a selected slot in the captured order', () => {
    const startOrder = ['/a', '/b', '/c'];
    expect(moveProjectToSlot(startOrder, '/a', 1)).toEqual(['/b', '/a', '/c']);
    expect(moveProjectToSlot(startOrder, '/a', 2)).toEqual(['/b', '/c', '/a']);
    expect(moveProjectToSlot(startOrder, '/a', 0)).toEqual(startOrder);
  });

  it('keeps order when the dragged project or target slot is missing', () => {
    expect(moveProjectToSlot(['/a', '/b'], '/missing', 1)).toEqual(['/a', '/b']);
    expect(moveProjectToSlot(['/a', '/b'], '/a', 2)).toEqual(['/a', '/b']);
    expect(moveProjectRelative(['/a', '/b'], '/a', '/missing', 'before')).toEqual(['/a', '/b']);
  });

  it('keeps relative moves available to keyboard sorting', () => {
    expect(moveProjectRelative(['/a', '/b', '/c'], '/a', '/b', 'after')).toEqual([
      '/b',
      '/a',
      '/c',
    ]);
  });

  it('uses the slot under the pointer, including the dragged project placeholder', () => {
    const slots = [{ rect: rect(0, 0) }, { rect: rect(120, 0) }, { rect: rect(240, 0) }];

    expect(projectGridSlotAtPoint(slots, { x: 3, y: 97 })).toBe(0);
    expect(projectGridSlotAtPoint(slots, { x: 219, y: 40 })).toBe(1);
  });

  it('uses the closest slot for gaps between cards', () => {
    expect(
      projectGridSlotAtPoint([{ rect: rect(0, 0) }, { rect: rect(120, 0) }], { x: 112, y: 50 })
    ).toBe(1);
  });

  it('identifies before and after edges while leaving a folder center available for nesting', () => {
    const target = rect(120, 0);
    expect(projectGridEdgeAtPoint(target, { x: 125, y: 50 })).toBe('before');
    expect(projectGridEdgeAtPoint(target, { x: 215, y: 50 })).toBe('after');
    expect(projectGridEdgeAtPoint(target, { x: 170, y: 50 })).toBeNull();
    expect(projectGridEdgeAtPoint(target, { x: 300, y: 50 })).toBeNull();
  });

  it('uses only the top and bottom of full-width list rows for reorder edges', () => {
    const row = rect(0, 100, 800, 48);
    expect(projectListEdgeAtPoint(row, { x: 790, y: 103 })).toBe('before');
    expect(projectListEdgeAtPoint(row, { x: 5, y: 145 })).toBe('after');
    expect(projectListEdgeAtPoint(row, { x: 400, y: 124 })).toBeNull();
    expect(projectListEdgeAtPoint(row, { x: 810, y: 124 })).toBeNull();
  });
});
