import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyManualProjectOrder,
  readManualProjectOrder,
  saveManualProjectOrder,
} from './projectOrder';

describe('manual dashboard project order', () => {
  beforeEach(() => localStorage.clear());

  it('persists independently for each workspace and folder', () => {
    saveManualProjectOrder('workspace-a', null, ['/p/b', '/p/a']);
    saveManualProjectOrder('workspace-a', 'folder-1', ['/p/c']);
    saveManualProjectOrder('workspace-b', null, ['/p/d']);

    expect(readManualProjectOrder('workspace-a', null)).toEqual(['/p/b', '/p/a']);
    expect(readManualProjectOrder('workspace-a', 'folder-1')).toEqual(['/p/c']);
    expect(readManualProjectOrder('workspace-b', null)).toEqual(['/p/d']);
  });

  it('keeps mixed folder and project keys in manual order', () => {
    const mixedOrder = ['folder:folder-1', '/p/a', 'folder:folder-2'];
    saveManualProjectOrder('workspace-a', 'folder-parent', mixedOrder);

    expect(readManualProjectOrder('workspace-a', 'folder-parent')).toEqual(mixedOrder);
  });

  it('drops missing projects and appends new projects in incoming order', () => {
    const projects = [{ path: '/p/a' }, { path: '/p/c' }, { path: '/p/d' }];

    expect(applyManualProjectOrder(projects, ['/p/b', '/p/c', '/p/a'])).toEqual([
      projects[1],
      projects[0],
      projects[2],
    ]);
  });

  it('ignores malformed or non-string stored values', () => {
    localStorage.setItem('ship-studio-project-order-v1:workspace-a:root', '{bad json');
    expect(readManualProjectOrder('workspace-a', null)).toEqual([]);

    localStorage.setItem('ship-studio-project-order-v1:workspace-b:root', '["/p/a",2,"/p/a"]');
    expect(readManualProjectOrder('workspace-b', null)).toEqual(['/p/a']);
  });
});
