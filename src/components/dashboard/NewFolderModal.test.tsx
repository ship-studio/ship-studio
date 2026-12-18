import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { NewFolderModal } from './NewFolderModal';

describe('NewFolderModal appearance fields', () => {
  it('limits descriptions by Unicode code point and saves selected appearance keys', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn().mockResolvedValue(undefined);

    render(<NewFolderModal isOpen onClose={vi.fn()} onCreate={onCreate} />);

    const description = screen.getByRole('textbox', { name: /description/i });
    fireEvent.change(description, { target: { value: `${'a'.repeat(55)}😀z` } });
    expect(description).toHaveValue(`${'a'.repeat(55)}😀`);
    expect(screen.getByText('56/56')).toBeInTheDocument();
    fireEvent.change(description, { target: { value: 'Design system' } });
    await user.click(screen.getByRole('button', { name: 'code icon' }));
    await user.click(screen.getByRole('button', { name: 'blue colour' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Folder name' }), {
      target: { value: '  Assets  ' },
    });
    await user.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith('Assets', {
        description: 'Design system',
        icon: 'code',
        color: 'blue',
      })
    );
  });

  it('preloads edit values and sends null when appearance is cleared', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn().mockResolvedValue(undefined);

    render(
      <NewFolderModal
        isOpen
        onClose={vi.fn()}
        onCreate={onCreate}
        initialName="Design"
        initialDescription="UI patterns"
        initialIcon="code"
        initialColor="blue"
        title="Edit Folder"
        buttonLabel="Save"
      />
    );

    expect(screen.getByRole('textbox', { name: /description/i })).toHaveValue('UI patterns');
    expect(screen.getByRole('button', { name: 'code icon' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getByRole('button', { name: 'blue colour' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await user.click(screen.getByRole('button', { name: 'None' }));
    await user.click(screen.getByRole('button', { name: 'Default' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith('Design', {
        description: 'UI patterns',
        icon: null,
        color: null,
      })
    );
  });
});
