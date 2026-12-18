import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listFolders: vi.fn(),
  createFolder: vi.fn(),
  logger: { error: vi.fn() },
}));

vi.mock('../../lib/folders', () => ({
  listFolders: mocks.listFolders,
  createFolder: mocks.createFolder,
}));
vi.mock('../../lib/logger', () => ({ logger: mocks.logger }));

import { MoveFolderModal } from './MoveFolderModal';

describe('MoveFolderModal', () => {
  beforeEach(() => {
    mocks.listFolders.mockReset().mockResolvedValue([
      {
        id: 'parent',
        name: 'Parent',
        parent_id: null,
        project_count: 0,
        preview_thumbnails: [],
        updated_at: 2,
      },
      {
        id: 'child',
        name: 'Child',
        parent_id: 'parent',
        project_count: 0,
        preview_thumbnails: [],
        updated_at: 1,
      },
    ]);
    mocks.createFolder.mockReset().mockResolvedValue({ id: 'new-folder' });
    mocks.logger.error.mockClear();
  });

  it('creates a destination folder under the current dashboard folder', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <MoveFolderModal
        isOpen
        onClose={onClose}
        onSelect={onSelect}
        projectName="Alpha"
        currentFolderId={null}
        parentFolderId="parent"
      />
    );

    expect(await screen.findByRole('button', { name: /Child/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'New Folder' }));
    await user.type(screen.getByRole('textbox', { name: 'New folder name' }), 'New child');
    await user.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(mocks.createFolder).toHaveBeenCalledWith('New child', 'parent'));
    expect(onSelect).toHaveBeenCalledWith('new-folder');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('shows a retry action when folders fail to load', async () => {
    const user = userEvent.setup();
    mocks.listFolders.mockRejectedValueOnce(new Error('folder service unavailable'));
    render(
      <MoveFolderModal
        isOpen
        onClose={vi.fn()}
        onSelect={vi.fn()}
        projectName="Alpha"
        currentFolderId={null}
      />
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(/folder service unavailable/i);
    mocks.listFolders.mockResolvedValueOnce([]);
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('ignores a retry failure from a previous open session', async () => {
    const user = userEvent.setup();
    let rejectRetry!: (error: Error) => void;
    mocks.listFolders
      .mockRejectedValueOnce(new Error('initial failure'))
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectRetry = reject;
          })
      )
      .mockResolvedValueOnce([]);
    const props = {
      onClose: vi.fn(),
      onSelect: vi.fn(),
      projectName: 'Alpha',
      currentFolderId: null,
    };
    const { rerender } = render(<MoveFolderModal {...props} isOpen />);

    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    rerender(<MoveFolderModal {...props} isOpen={false} />);
    rerender(<MoveFolderModal {...props} isOpen />);
    expect(await screen.findByRole('button', { name: /No Folder/ })).toBeInTheDocument();
    rejectRetry(new Error('stale retry failure'));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });
});
