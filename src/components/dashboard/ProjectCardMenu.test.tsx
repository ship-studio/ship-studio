import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ProjectCardMenu } from './ProjectCardMenu';

function renderMenu(onOpenSettings = vi.fn()) {
  return render(
    <ProjectCardMenu
      onOpenSettings={onOpenSettings}
      hideMainBranchWarning={false}
      onToggleMainBranchWarning={vi.fn()}
      onDelete={vi.fn()}
    />
  );
}

describe('ProjectCardMenu', () => {
  it('opens project settings from the project options menu', async () => {
    const user = userEvent.setup();
    const onOpenSettings = vi.fn();
    renderMenu(onOpenSettings);

    await user.click(screen.getByRole('button', { name: 'Project options' }));
    await user.click(screen.getByRole('menuitem', { name: 'Project Settings' }));

    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('allows thumbnail regeneration while the project server is stopped', async () => {
    const user = userEvent.setup();
    const onRegenerateThumbnail = vi.fn();
    render(
      <ProjectCardMenu
        hideMainBranchWarning={false}
        onToggleMainBranchWarning={vi.fn()}
        onDelete={vi.fn()}
        onRegenerateThumbnail={onRegenerateThumbnail}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Project options' }));

    await user.click(screen.getByRole('menuitem', { name: 'Regenerate thumbnail' }));

    expect(onRegenerateThumbnail).toHaveBeenCalledTimes(1);
  });

  it('blocks another thumbnail regeneration while a capture is in progress', async () => {
    const user = userEvent.setup();
    render(
      <ProjectCardMenu
        hideMainBranchWarning={false}
        onToggleMainBranchWarning={vi.fn()}
        onDelete={vi.fn()}
        onRegenerateThumbnail={vi.fn()}
        isThumbnailCaptureInProgress
      />
    );

    await user.click(screen.getByRole('button', { name: 'Project options' }));

    expect(screen.getByRole('menuitem', { name: 'Regenerate thumbnail' })).toBeDisabled();
  });
});
