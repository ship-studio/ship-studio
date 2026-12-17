import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DashboardProject } from '../../lib/project';
import { useProjectGridDrag } from '../../hooks/useProjectGridDrag';
import '../../styles/features/dashboard/project-grid-drag.css';
import { ProjectCard } from './ProjectCard';

vi.mock('./ProjectCardMenu', () => ({ ProjectCardMenu: () => null }));

const project: DashboardProject = {
  name: 'Preview project',
  path: '/projects/preview',
  thumbnail: null,
  last_opened: null,
  git_branch: null,
  uncommitted_count: null,
  auto_accept_mode: null,
  hide_main_branch_warning: null,
  is_external: false,
  workspace_subpath: null,
  worktree_count: null,
};

const secondProject = { ...project, name: 'Second project', path: '/projects/second' };

function ProjectCardDragHarness({
  onSelect,
  onReorderProjects,
}: {
  onSelect: () => void;
  onReorderProjects?: (orderedPaths: string[]) => void;
}) {
  const { activeMode, gridRef, onGridPointerDown, onGridClickCapture } = useProjectGridDrag({
    projectPaths: [project.path, secondProject.path],
    canReorder: true,
    canDropIntoFolder: false,
    onReorderProjects,
  });

  return (
    <div
      className="project-grid"
      ref={gridRef}
      onPointerDown={onGridPointerDown}
      onClickCapture={onGridClickCapture}
    >
      {[project, secondProject].map((item) => (
        <div
          className="project-grid-drag-item"
          data-project-grid-item="true"
          data-project-grid-key={item.path}
          data-project-grid-kind="project"
          data-project-grid-name={item.name}
          data-project-grid-dragging={activeMode === 'pointer' ? 'true' : undefined}
          key={item.path}
        >
          <ProjectCard
            project={item}
            thumbnailData="data:image/png;base64,preview"
            onSelect={onSelect}
            onDelete={vi.fn()}
            onToggleMainBranchWarning={vi.fn()}
          />
        </div>
      ))}
    </div>
  );
}

describe('ProjectCard preview drag surface', () => {
  it('keeps preview clicks working through descendant blur while dragging', async () => {
    const onSelect = vi.fn();
    const onReorderProjects = vi.fn();
    const { container } = render(
      <ProjectCardDragHarness onSelect={onSelect} onReorderProjects={onReorderProjects} />
    );

    const thumbnail = screen.getByRole('button', { name: 'Open Preview project' });
    const secondThumbnail = screen.getByRole('button', { name: 'Open Second project' });
    const image = screen.getByRole('img', { name: 'Preview project' });

    expect(image.draggable).toBe(false);
    fireEvent.click(thumbnail);
    expect(onSelect).toHaveBeenCalledOnce();

    const grid = container.querySelector('.project-grid') as HTMLDivElement;
    const [source, target] = Array.from(
      container.querySelectorAll<HTMLElement>('[data-project-grid-item]')
    );
    vi.spyOn(grid, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 100,
      width: 400,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(source, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 100,
      bottom: 100,
      width: 100,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
      left: 200,
      top: 0,
      right: 300,
      bottom: 100,
      width: 100,
      height: 100,
      x: 200,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    const pointer = (target: Element | Window, type: string, clientX: number) => {
      const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        clientX,
        clientY: 10,
      });
      target.dispatchEvent(event);
    };

    secondThumbnail.focus();
    act(() => {
      pointer(thumbnail, 'pointerdown', 10);
      thumbnail.focus();
      pointer(window, 'pointermove', 20);
    });

    expect(document.querySelector('[data-project-grid-dragging="true"]')).not.toBeNull();
    secondThumbnail.focus();
    thumbnail.focus();
    expect(document.activeElement).toBe(thumbnail);

    expect(document.querySelector('[data-project-grid-dragging="true"]')).not.toBeNull();
    expect(onReorderProjects).not.toHaveBeenCalled();

    await act(async () => {
      pointer(window, 'pointercancel', 20);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(document.querySelector('[data-project-grid-dragging="true"]')).toBeNull()
    );
    fireEvent.click(thumbnail);
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it('cancels a drag candidate when the window itself blurs', async () => {
    const onSelect = vi.fn();
    render(<ProjectCardDragHarness onSelect={onSelect} />);
    const thumbnail = screen.getByRole('button', { name: 'Open Preview project' });

    const pointer = (target: Element | Window, type: string, clientX: number) => {
      const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        clientX,
        clientY: 10,
      });
      target.dispatchEvent(event);
    };

    act(() => {
      pointer(thumbnail, 'pointerdown', 10);
      const blur = new FocusEvent('blur');
      Object.defineProperty(blur, 'target', { value: window });
      window.dispatchEvent(blur);
      pointer(window, 'pointermove', 20);
    });

    await waitFor(() =>
      expect(document.querySelector('[data-project-grid-dragging="true"]')).toBeNull()
    );
  });
});
