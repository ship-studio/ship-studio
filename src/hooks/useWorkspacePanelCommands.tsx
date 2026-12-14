import {
  ElementLinkIcon,
  FileIcon,
  FilesPanelIcon,
  PlusIcon,
  VariablesIcon,
} from '@/components/icons';
import { useCommands } from '../commands/useCommands';

interface Params {
  isAgentPanelHidden: boolean;
  toggleAgentPanel: () => void;
  agentPanelDocked: boolean;
  toggleAgentPanelDocked: () => void;
  elementTreeDocked: boolean;
  toggleElementTreeDocked: () => void;
  addPanelOpen: boolean;
  addPanelAvailable: boolean;
  toggleAddPanel: () => void;
  variablesPanelDocked: boolean;
  toggleVariablesPanelDocked: () => void;
  isWebProject: boolean;
  variablesPanelOpen: boolean;
  toggleVariablesPanel: () => void;
  pagesPanelDocked: boolean;
  togglePagesPanelDocked: () => void;
  pagesPanelOpen: boolean;
  togglePagesPanel: () => void;
  panelLinkingEnabled: boolean;
  togglePanelLinking: () => void;
  showPreviewLogs: boolean;
  togglePreviewLogs: () => void;
  filesPanelVisible: boolean;
  isFocusMode: boolean;
  toggleFilesPanel: () => void;
}

/** Registers the workspace panel actions exposed by the Cmd+K palette. */
export function useWorkspacePanelCommands({
  isAgentPanelHidden,
  toggleAgentPanel,
  agentPanelDocked,
  toggleAgentPanelDocked,
  elementTreeDocked,
  toggleElementTreeDocked,
  addPanelOpen,
  addPanelAvailable,
  toggleAddPanel,
  variablesPanelDocked,
  toggleVariablesPanelDocked,
  isWebProject,
  variablesPanelOpen,
  toggleVariablesPanel,
  pagesPanelDocked,
  togglePagesPanelDocked,
  pagesPanelOpen,
  togglePagesPanel,
  panelLinkingEnabled,
  togglePanelLinking,
  showPreviewLogs,
  togglePreviewLogs,
  filesPanelVisible,
  isFocusMode,
  toggleFilesPanel,
}: Params): void {
  useCommands(
    () => [
      {
        id: 'workspace.toggleAgentPanel',
        title: isAgentPanelHidden ? 'Show Agent panel' : 'Hide Agent panel',
        category: 'action',
        when: 'project',
        keywords: ['terminal', 'pane', 'sidebar'],
        run: toggleAgentPanel,
      },
      {
        id: 'workspace.toggleAgentPanelPin',
        title: agentPanelDocked ? 'Float Agent panel' : 'Dock Agent panel',
        category: 'action',
        when: 'project',
        keywords: ['terminal', 'pane', 'pin', 'float', 'dock'],
        run: toggleAgentPanelDocked,
      },
      {
        id: 'workspace.toggleElementTreePin',
        title: elementTreeDocked ? 'Float Elements panel' : 'Dock Elements panel',
        category: 'action',
        when: 'project',
        keywords: ['elements', 'tree', 'navigator', 'pin', 'float', 'dock'],
        run: toggleElementTreeDocked,
      },
      {
        id: 'workspace.toggleAddPanel',
        title: addPanelOpen ? 'Hide Add panel' : 'Show Add panel',
        icon: <PlusIcon size={14} />,
        category: 'action',
        when: ({ kind }) => kind === 'project' && addPanelAvailable,
        keywords: ['add', 'insert', 'element', 'elements', 'panel'],
        run: toggleAddPanel,
      },
      {
        id: 'workspace.toggleVariablesPanelPin',
        title: variablesPanelDocked ? 'Float Variables panel' : 'Dock Variables panel',
        icon: <VariablesIcon size={14} />,
        category: 'action',
        when: ({ kind }) => kind === 'project' && isWebProject,
        keywords: ['variables', 'css', 'token', 'pin', 'float', 'dock'],
        run: toggleVariablesPanelDocked,
      },
      {
        id: 'css.variables',
        title: variablesPanelOpen ? 'Hide Variables panel' : 'Show Variables panel',
        icon: <VariablesIcon size={14} />,
        category: 'action',
        when: ({ kind }) => kind === 'project' && isWebProject,
        keywords: ['css', 'variable', 'custom property', 'token', 'theme', '--'],
        run: toggleVariablesPanel,
      },
      {
        id: 'workspace.toggleFilesPanel',
        title: filesPanelVisible ? 'Hide Files panel' : 'Show Files panel',
        icon: <FilesPanelIcon size={14} />,
        category: 'action',
        when: ({ kind }) => kind === 'project' && !isFocusMode,
        keywords: ['files', 'file browser', 'tree', 'search', 'source'],
        run: toggleFilesPanel,
      },
      {
        id: 'workspace.togglePagesPanelPin',
        title: pagesPanelDocked ? 'Float Pages panel' : 'Dock Pages panel',
        icon: <FileIcon size={14} />,
        category: 'action',
        when: ({ kind }) => kind === 'project' && isWebProject,
        keywords: ['pages', 'routes', 'pin', 'float', 'dock'],
        run: togglePagesPanelDocked,
      },
      {
        id: 'workspace.togglePagesPanel',
        title: pagesPanelOpen ? 'Hide Pages panel' : 'Show Pages panel',
        icon: <FileIcon size={14} />,
        category: 'action',
        when: ({ kind }) => kind === 'project' && isWebProject,
        keywords: ['pages', 'routes', 'navigation'],
        run: togglePagesPanel,
      },
      {
        id: 'workspace.toggleInspector',
        title: showPreviewLogs ? 'Hide Inspector' : 'Show Inspector',
        category: 'action',
        when: 'project',
        keywords: ['preview', 'browser tools', 'logs', 'console', 'network'],
        run: togglePreviewLogs,
      },
      {
        id: 'workspace.togglePanelLinking',
        title: panelLinkingEnabled ? 'Allow multiple workspace panels' : 'Link workspace panels',
        icon: <ElementLinkIcon size={14} />,
        category: 'action',
        when: 'project',
        keywords: ['panel', 'single', 'multiple', 'link', 'unlink', 'layout'],
        run: togglePanelLinking,
      },
    ],
    [
      isAgentPanelHidden,
      toggleAgentPanel,
      agentPanelDocked,
      toggleAgentPanelDocked,
      elementTreeDocked,
      toggleElementTreeDocked,
      addPanelOpen,
      addPanelAvailable,
      toggleAddPanel,
      variablesPanelDocked,
      toggleVariablesPanelDocked,
      isWebProject,
      variablesPanelOpen,
      toggleVariablesPanel,
      panelLinkingEnabled,
      togglePanelLinking,
      showPreviewLogs,
      togglePreviewLogs,
      filesPanelVisible,
      isFocusMode,
      toggleFilesPanel,
      pagesPanelDocked,
      togglePagesPanelDocked,
      pagesPanelOpen,
      togglePagesPanel,
    ]
  );
}
