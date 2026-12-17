import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FolderCard } from './FolderCard';

const folder = {
  id: 'folder-1',
  name: 'Nested',
  parent_id: 'parent-1',
  project_count: 0,
  preview_thumbnails: [],
  updated_at: 0,
};

describe('FolderCard', () => {
  it('exposes an accessible back action on the retained folder card', async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    const onNavigateRoot = vi.fn();
    const describedFolder = Object.assign({}, folder, { description: 'Folder details' });
    render(
      <FolderCard
        folder={describedFolder}
        onOpen={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onBack={onBack}
        onNavigateRoot={onNavigateRoot}
        backLabel="Parent"
      />
    );

    const backActions = screen.getAllByRole('button', { name: 'Back to Parent' });
    expect(backActions).toHaveLength(2);
    backActions.forEach((backAction) => {
      expect(backAction).not.toHaveAttribute('aria-describedby');
    });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    await user.click(screen.getByText('Back'));
    await user.click(screen.getByRole('button', { name: 'Back to All Projects' }));

    expect(onBack).toHaveBeenCalledOnce();
    expect(onNavigateRoot).toHaveBeenCalledOnce();
  });

  it('offers the move up action only when a callback is provided', async () => {
    const user = userEvent.setup();
    const onMoveUp = vi.fn();
    const { rerender } = render(
      <FolderCard folder={folder} onOpen={vi.fn()} onRename={vi.fn()} onDelete={vi.fn()} />
    );

    await user.click(screen.getByRole('button', { name: 'Folder options' }));
    expect(screen.queryByRole('menuitem', { name: 'Move up one level' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Folder options' }));

    rerender(
      <FolderCard
        folder={folder}
        onOpen={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onMoveUp={onMoveUp}
      />
    );
    await user.click(screen.getByRole('button', { name: 'Folder options' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move up one level' }));

    await waitFor(() => expect(onMoveUp).toHaveBeenCalledOnce());
  });

  it('shows folder appearance and exposes its full description as an accessible tooltip', () => {
    const description = 'A focused collection of projects with a particularly long description';
    const configuredFolder = Object.assign({}, folder, {
      description,
      icon: 'branch',
      color: 'blue',
    });

    render(
      <FolderCard
        folder={configuredFolder}
        onOpen={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    const tooltip = screen.getByRole('tooltip');
    const openButton = screen.getByRole('button', { name: 'Open folder Nested' });
    expect(tooltip).toHaveTextContent(description);
    expect(tooltip).not.toHaveAttribute('title');
    expect(openButton).toHaveAttribute('aria-describedby', tooltip.id);
    expect(document.querySelector('.folder-card-info')).not.toHaveClass(
      'folder-card-info--described'
    );
    expect(document.querySelector('[data-icon-name="BranchIcon"]')).toBeInTheDocument();
    expect(document.querySelector('.folder-card')).toHaveStyle({ '--folder-color': '#3b82f6' });
  });

  it('labels the appearance editing action as Edit folder', async () => {
    const user = userEvent.setup();
    render(<FolderCard folder={folder} onOpen={vi.fn()} onRename={vi.fn()} onDelete={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Folder options' }));
    expect(screen.getByRole('menuitem', { name: 'Edit folder' })).toBeInTheDocument();
  });
});
