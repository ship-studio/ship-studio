import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AddPanel } from './AddPanel';

afterEach(() => vi.unstubAllGlobals());

it('filters the Add catalog by element label and HTML tag, and restores it when cleared', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  render(
    <AddPanel
      dock={undefined}
      docked={false}
      visible
      editorSupported
      editModeActive
      projectType="astro"
      busy={false}
      selection={null}
      onToggleDocked={vi.fn()}
      onClose={vi.fn()}
      onInsert={vi.fn()}
      onToast={vi.fn()}
      onBeginInsertDrag={vi.fn()}
      onUpdateInsertDrag={vi.fn()}
      onFinishInsertDrag={vi.fn()}
      onEnableEdit={vi.fn()}
    />
  );
  const search = screen.getByRole('searchbox', { name: 'Search elements' });
  expect(screen.getByRole('heading', { name: 'HTML' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Astro' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^Condition,/ })).toBeInTheDocument();
  for (const label of [
    'Article',
    'Heading 4',
    'Heading 5',
    'Heading 6',
    'Blockquote',
    'Divider',
    'Ordered list',
    'Figure',
    'Textarea',
    'Select',
  ]) {
    expect(screen.getByRole('button', { name: new RegExp('^' + label + ',') })).toBeInTheDocument();
  }
  const textSection = screen.getByText('Text').closest('details');
  expect(textSection).not.toBeNull();
  expect(textSection).toHaveProperty('open', true);

  fireEvent.click(screen.getByText('Text'));
  expect(textSection).toHaveProperty('open', false);

  const logicSection = screen.getByText('Logic').closest('details');
  fireEvent.click(screen.getByRole('button', { name: 'Collapse all HTML sections' }));
  expect(logicSection).toHaveProperty('open', true);

  fireEvent.click(screen.getByRole('button', { name: 'Expand all HTML sections' }));
  fireEvent.click(screen.getByRole('button', { name: 'Collapse all Astro sections' }));
  expect(logicSection).toHaveProperty('open', false);
  expect(textSection).toHaveProperty('open', true);

  fireEvent.change(search, { target: { value: '  heading  ' } });
  expect(screen.getAllByRole('button', { name: /^Heading \d,/ })).toHaveLength(6);
  const filteredTextSection = screen.getByText('Text').closest('details');
  expect(filteredTextSection).not.toBeNull();
  expect(filteredTextSection).toHaveProperty('open', true);

  fireEvent.click(screen.getByRole('button', { name: 'Collapse all HTML sections' }));
  expect(filteredTextSection).toHaveProperty('open', false);

  fireEvent.change(search, { target: { value: 'IMG' } });
  expect(screen.getByRole('button', { name: /^Image,/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Heading 1,/ })).toBeNull();

  fireEvent.change(search, { target: { value: 'no such element' } });
  expect(screen.getByRole('status')).toHaveTextContent('No matching elements.');

  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
  expect(screen.getByRole('button', { name: /^Heading 1,/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^Image,/ })).toBeInTheDocument();
});

it('keeps the catalog searchable when Edit mode is off and enables editing only on request', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  const onEnableEdit = vi.fn();
  render(
    <AddPanel
      dock={undefined}
      docked={false}
      visible
      editorSupported
      editModeActive={false}
      projectType="astro"
      busy={false}
      selection={null}
      onToggleDocked={vi.fn()}
      onClose={vi.fn()}
      onInsert={vi.fn()}
      onToast={vi.fn()}
      onBeginInsertDrag={vi.fn()}
      onUpdateInsertDrag={vi.fn()}
      onFinishInsertDrag={vi.fn()}
      onEnableEdit={onEnableEdit}
    />
  );

  expect(screen.getByRole('searchbox', { name: 'Search elements' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'HTML' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^Heading 1,/ })).toBeDisabled();
  expect(onEnableEdit).not.toHaveBeenCalled();

  fireEvent.change(screen.getByRole('searchbox', { name: 'Search elements' }), {
    target: { value: 'image' },
  });
  expect(screen.getByRole('button', { name: /^Image,/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Heading 1,/ })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Turn on Edit mode' }));
  expect(onEnableEdit).toHaveBeenCalledOnce();
});
