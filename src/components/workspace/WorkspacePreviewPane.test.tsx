import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspacePreviewPane, type WorkspacePreviewPaneProps } from './WorkspacePreviewPane';

vi.mock('../preview/Preview', async () => {
  const React = await import('react');
  const ReactDOM = await import('react-dom');
  return {
    Preview: ({ canvasActive }: { canvasActive: boolean }) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement('div', {
          'data-testid': 'preview-instance',
          'data-active': canvasActive,
        }),
        ReactDOM.createPortal(
          React.createElement('div', { 'data-testid': 'elements-panel' }),
          document.body
        )
      ),
  };
});

vi.mock('../code/CodeWorkspaceSurfaces', () => ({
  CodeWorkspaceSurfaces: ({ workspaceTab }: { workspaceTab: string }) =>
    workspaceTab === 'code' ? <div data-testid="code-center" /> : null,
}));
vi.mock('./BranchPRTabContainer', () => ({ BranchPRTabContainer: () => null }));
vi.mock('../preview/DeviceMirror', () => ({ DeviceMirror: () => null }));
vi.mock('../shopify/ShopifySetup', () => ({ ShopifySetup: () => null }));

afterEach(cleanup);

function paneProps(workspaceTab: 'preview' | 'code'): WorkspacePreviewPaneProps {
  return {
    currentProject: { path: '/project', name: 'Project', thumbnail: null },
    previewRef: { current: null },
    workspaceTab,
    setWorkspaceTab: vi.fn(),
    hasPreview: true,
    projectTypeResolved: true,
    previewConnectionEnabled: true,
    serverAlreadyRunning: true,
    serverInstanceId: 1,
    projectType: 'vite',
    isWebProject: true,
    mobilePreviewAvailable: false,
    setCurrentPreviewPage: vi.fn(),
    onCanonicalPageChange: vi.fn(),
    templateRoute: null,
    templatePickerRequest: 0,
    devServerPort: 3000,
    handlePreviewReady: vi.fn(),
    isCropMode: false,
    handleCropStart: vi.fn(),
    handleCropComplete: vi.fn(),
    handleCropCancel: vi.fn(),
    isBranchSwitching: false,
    isRestartingDevServer: false,
    sendToClaude: vi.fn(),
    showPreviewLogs: false,
    togglePreviewLogs: vi.fn(),
    devServerOutput: '',
    devServerOutputVersion: 0,
    onDevServerInput: vi.fn(),
    onDevServerResize: vi.fn(),
    inspectTab: 'logs',
    setInspectTab: vi.fn(),
    healthPanelRef: { current: null },
    handleHealthOutput: vi.fn(),
    needsInstall: null,
    devServerUnexpectedExit: null,
    handleRestartDevServer: vi.fn(),
    onRunInstall: vi.fn(),
    openInCode: vi.fn(),
    codeTarget: null,
    filesPanelVisible: false,
    closeFilesPanel: vi.fn(),
    onFileSelected: vi.fn(),
    canUndo: false,
    canRedo: false,
    undoTitle: '',
    redoTitle: '',
    undoSnapshot: vi.fn(),
    redoSnapshot: vi.fn(),
    elementTreeVisible: true,
    elementTreePinned: true,
    toggleElementTreePinned: vi.fn(),
    closeElementTree: vi.fn(),
    setElementTreePreviewAvailable: vi.fn(),
    variablesPanelVisible: false,
    variablesPanelPinned: false,
    toggleVariablesPanelPinned: vi.fn(),
    closeVariablesPanel: vi.fn(),
    pluginProject: null,
    pluginActions: {} as WorkspacePreviewPaneProps['pluginActions'],
    pluginTheme: {} as WorkspacePreviewPaneProps['pluginTheme'],
    getSlotPlugins: () => [],
    shopify: { showGate: false, markReady: vi.fn(), connect: vi.fn() },
    branchTabs: {} as WorkspacePreviewPaneProps['branchTabs'],
  };
}

describe('WorkspacePreviewPane', () => {
  it('keeps Preview and its portal-backed panels mounted while switching to Code', () => {
    const { rerender } = render(<WorkspacePreviewPane {...paneProps('preview')} />);
    const preview = screen.getByTestId('preview-instance');
    const panel = screen.getByTestId('elements-panel');
    expect(preview).toHaveAttribute('data-active', 'true');
    expect(panel).toBeInTheDocument();

    rerender(<WorkspacePreviewPane {...paneProps('code')} />);

    expect(screen.getByTestId('preview-instance')).toBe(preview);
    expect(preview).toHaveAttribute('data-active', 'false');
    expect(document.querySelector('.preview-center-surface')).toHaveAttribute('inert');
    expect(screen.getByTestId('code-center')).toBeInTheDocument();
    expect(screen.getByTestId('elements-panel')).toBe(panel);

    rerender(<WorkspacePreviewPane {...paneProps('preview')} />);
    expect(screen.getByTestId('preview-instance')).toBe(preview);
    expect(preview).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('elements-panel')).toBe(panel);
  });
});
