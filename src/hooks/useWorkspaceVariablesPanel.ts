/**
 * Open state for the CSS Variables panel, owned by the workspace so the header
 * can render its toggle and the palette can reach it.
 *
 * Variables are edited against the live preview, so opening the panel starts
 * the dev server. Code keeps its center surface when Variables opens;
 * Branches and PRs still return to Preview because they are routes.
 */
import { useCallback, useEffect, useState } from 'react';

interface Params {
  isWebProject: boolean;
  workspaceTab: string;
  isPreviewHidden: boolean;
  projectPath: string;
  setIsPreviewHidden: (hidden: boolean) => void;
  setWorkspaceTab: (tab: 'preview' | 'code' | 'branches' | 'prs') => void;
  startDevServer: () => Promise<void> | void;
  needsInstall?: boolean;
  onRetentionPathChange?: (projectPath: string | null) => void;
}

export function useWorkspaceVariablesPanel({
  isWebProject,
  workspaceTab,
  isPreviewHidden,
  projectPath,
  setIsPreviewHidden,
  setWorkspaceTab,
  startDevServer,
  needsInstall = false,
  onRetentionPathChange,
}: Params) {
  const [visible, setVisible] = useState(false);

  // The panel edits one project's stylesheets; carrying it across a project
  // switch would show the previous project's variables. Adjusted during render
  // rather than in an effect — React re-runs this render before committing, so
  // the panel is never painted open against the wrong project, and it does not
  // trip the cascading-render that set-state-in-effect exists to catch.
  const [seenPath, setSeenPath] = useState(projectPath);
  if (projectPath !== seenPath) {
    setSeenPath(projectPath);
    setVisible(false);
  }

  const open =
    isWebProject &&
    (workspaceTab === 'preview' || workspaceTab === 'code') &&
    !isPreviewHidden &&
    visible;

  useEffect(() => {
    onRetentionPathChange?.(open && workspaceTab === 'code' ? projectPath : null);
    return () => onRetentionPathChange?.(null);
  }, [onRetentionPathChange, open, projectPath, workspaceTab]);

  // The Preview owns the install prompt. If its prerequisite becomes known
  // while Variables is open over Code, switch the center surface to Preview.
  useEffect(() => {
    if (open && needsInstall && workspaceTab === 'code') setWorkspaceTab('preview');
  }, [needsInstall, open, setWorkspaceTab, workspaceTab]);

  const toggle = useCallback(() => {
    const shouldOpen = !open;
    setVisible(shouldOpen);
    onRetentionPathChange?.(shouldOpen && workspaceTab === 'code' ? projectPath : null);
    if (!shouldOpen) return;
    setIsPreviewHidden(false);
    if (workspaceTab !== 'code') {
      setWorkspaceTab('preview');
    }
    void Promise.resolve(startDevServer()).catch(() => undefined);
  }, [
    onRetentionPathChange,
    open,
    projectPath,
    setIsPreviewHidden,
    setWorkspaceTab,
    startDevServer,
    workspaceTab,
  ]);

  return { open, setVisible, toggle };
}
