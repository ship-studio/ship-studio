import { CodeTab } from './CodeTab';
import type { CodeRevealTarget } from '../../lib/code';
import { FileTreeProvider } from './FileTreeContext';
import { FilesPanel } from './FilesPanel';

interface CodeWorkspaceSurfacesProps {
  projectPath: string;
  filesPanelVisible: boolean;
  onCloseFilesPanel: () => void;
  onFileSelected: (path: string) => void;
  workspaceTab: 'preview' | 'code' | 'branches' | 'prs';
  onSendToAgent: (text: string) => unknown;
  revealTarget: CodeRevealTarget | null;
}

export function CodeWorkspaceSurfaces({
  projectPath,
  filesPanelVisible,
  onCloseFilesPanel,
  onFileSelected,
  workspaceTab,
  onSendToAgent,
  revealTarget,
}: CodeWorkspaceSurfacesProps) {
  return (
    <FileTreeProvider
      key={projectPath}
      projectPath={projectPath}
      enabled={filesPanelVisible || workspaceTab === 'code'}
    >
      <FilesPanel
        projectPath={projectPath}
        visible={filesPanelVisible}
        onClose={onCloseFilesPanel}
        onSelectFile={onFileSelected}
        revealTarget={revealTarget}
      />
      {workspaceTab === 'code' && (
        <div className="code-workspace-surface">
          <CodeTab
            projectPath={projectPath}
            onSendToAgent={onSendToAgent}
            revealTarget={revealTarget}
          />
        </div>
      )}
    </FileTreeProvider>
  );
}
