import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useWorkspaceVariablesPanel } from './useWorkspaceVariablesPanel';

type Props = {
  workspaceTab: string;
  needsInstall: boolean;
};

function setup(initialProps: Props) {
  const setWorkspaceTab = vi.fn();
  const onRetentionPathChange = vi.fn();
  const hook = renderHook(
    ({ workspaceTab, needsInstall }: Props) =>
      useWorkspaceVariablesPanel({
        isWebProject: true,
        workspaceTab,
        isPreviewHidden: false,
        projectPath: '/project',
        setIsPreviewHidden: vi.fn(),
        setWorkspaceTab,
        startDevServer: vi.fn().mockResolvedValue(undefined),
        needsInstall,
        onRetentionPathChange,
      }),
    { initialProps }
  );
  return { ...hook, setWorkspaceTab, onRetentionPathChange };
}

describe('useWorkspaceVariablesPanel', () => {
  it('retains the Code project while Variables is open and releases it on close', () => {
    const { result, onRetentionPathChange } = setup({ workspaceTab: 'code', needsInstall: false });
    act(() => result.current.toggle());
    expect(onRetentionPathChange).toHaveBeenLastCalledWith('/project');
    expect(result.current.open).toBe(true);

    act(() => result.current.toggle());
    expect(onRetentionPathChange).toHaveBeenLastCalledWith(null);
    expect(result.current.open).toBe(false);
  });

  it('keeps the project retained when switching from Preview to Code with Variables open', () => {
    const { result, onRetentionPathChange, rerender } = setup({
      workspaceTab: 'preview',
      needsInstall: false,
    });
    act(() => result.current.toggle());
    expect(result.current.open).toBe(true);
    expect(onRetentionPathChange).toHaveBeenLastCalledWith('/project');

    rerender({ workspaceTab: 'code', needsInstall: false });

    expect(result.current.open).toBe(true);
    expect(onRetentionPathChange).toHaveBeenLastCalledWith('/project');
  });

  it('shows Preview when the install prerequisite is already known or appears while open', () => {
    const alreadyRequired = setup({ workspaceTab: 'code', needsInstall: true });
    act(() => alreadyRequired.result.current.toggle());
    expect(alreadyRequired.setWorkspaceTab).toHaveBeenCalledWith('preview');

    const asyncRequired = setup({ workspaceTab: 'code', needsInstall: false });
    act(() => asyncRequired.result.current.toggle());
    asyncRequired.rerender({ workspaceTab: 'code', needsInstall: true });
    expect(asyncRequired.setWorkspaceTab).toHaveBeenCalledWith('preview');
  });
});
