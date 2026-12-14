import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { join } from '@tauri-apps/api/path';
import {
  CloseIcon,
  ContractVerticalIcon,
  ExpandVerticalIcon,
  PinIcon,
  ResetIcon,
  FolderPlusIcon,
} from '@/components/icons';
import { useSharedFileTree } from './FileTreeContext';
import { FileTree } from './FileTree';
import { IconButton } from '../primitives/IconButton';
import { SearchField } from '../primitives/SearchField';
import { Spinner } from '../primitives/Spinner';
import { Button } from '../primitives/Button';
import type { FileTreeNode } from '../../lib/code';
import { fileManagerName } from '../../lib/setup';
import { DockablePanel } from '../primitives/DockablePanel';
import { usePanelDockBinding } from '../../contexts/PanelDockContext';
import { isDocked } from '../../lib/workspaceLayout';
import { usePanelDock } from '../../contexts/PanelDockContext';
import { ToggleButton } from '../primitives/ToggleButton';
import { ModalFrame } from '../primitives/ModalFrame';
import { TextField } from '../primitives/TextField';
import { useOptionalToast } from '../../contexts/ToastContext';
import { useCopyToClipboard } from '../../hooks/useCopyToClipboard';
import { useAsyncState } from '../../hooks/useAsyncState';
import { useCommands } from '../../commands/useCommands';
import type { Command } from '../../commands/types';
import {
  createProjectEntry,
  deleteProjectEntry,
  moveProjectEntry,
  renameProjectEntry,
  revealProjectEntry,
  wrapProjectEntry,
} from '../../lib/code';
import { asCommandError, formatCommandError } from '../../lib/errors';
import type { FileTreeAction } from './FileTree';
import { CopyIcon, ExternalLinkIcon, FileIcon } from '@/components/icons';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '../primitives/ContextMenu';

interface FilesPanelProps {
  projectPath: string;
  visible: boolean;
  onClose: () => void;
  onSelectFile: (path: string) => void;
  revealTarget?: { file: string; line: number; requestId: number } | null;
}

type EntryDialog = {
  kind: 'new-file' | 'new-folder' | 'wrap-in-new-folder' | 'rename' | 'delete' | 'move-to-folder';
  path: string;
  name: string;
  isDirectory: boolean;
  destinationPath?: string;
};

export function FilesPanel({
  projectPath,
  visible,
  onClose,
  onSelectFile,
  revealTarget,
}: FilesPanelProps) {
  const {
    tree,
    expandedPaths,
    selectedFilePath,
    isLoadingTree,
    treeError,
    toggleDirectory,
    refreshTree,
    expandAllDirectories,
    collapseAllDirectories,
    selectFile,
    clearSelection,
    revealFile,
    isDirty,
    isSaving,
    isLoadingFile,
    expandDirectory,
    remapExpandedEntry,
    remapSelectedEntry,
    beginEntryMove,
    endEntryMove,
    isEntryMovePending,
    removeExpandedEntry,
  } = useSharedFileTree();
  const { showToast } = useOptionalToast();
  const { copy } = useCopyToClipboard({ onCopy: () => showToast('Path copied', 'success') });
  const [dialog, setDialog] = useState<EntryDialog | null>(null);
  const directMutationRef = useRef(false);
  const workingRef = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [hasMutationError, setHasMutationError] = useState(false);
  const dock = usePanelDockBinding('files');
  const { layout, setDocked } = usePanelDock();
  const [searchQuery, setSearchQuery] = useState('');
  const handledRevealRef = useRef<FilesPanelProps['revealTarget']>(null);
  const pendingRevealPathRef = useRef<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!revealTarget || isLoadingTree || treeError || handledRevealRef.current === revealTarget)
      return;
    if (!revealFile(revealTarget.file)) return;
    handledRevealRef.current = revealTarget;
    pendingRevealPathRef.current = revealTarget.file;
    const resetSearch = window.setTimeout(() => setSearchQuery(''), 0);
    return () => window.clearTimeout(resetSearch);
  }, [isLoadingTree, revealFile, revealTarget, treeError]);
  useEffect(() => {
    if (!selectedFilePath || selectedFilePath !== pendingRevealPathRef.current) return;
    const selectedRow = bodyRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!selectedRow) return;
    selectedRow.scrollIntoView?.({ block: 'nearest' });
    pendingRevealPathRef.current = null;
  }, [expandedPaths, searchQuery, selectedFilePath]);
  const hasExpandedDirectories = expandedPaths.size > 0;
  const hasDirectories = useMemo(() => {
    const containsDirectory = (nodes: FileTreeNode[]): boolean =>
      nodes.some((node) => node.isDirectory || containsDirectory(node.children));
    return containsDirectory(tree);
  }, [tree]);
  const docked = isDocked(layout, 'files');
  const selectedNode = useMemo(() => {
    const find = (nodes: FileTreeNode[]): FileTreeNode | null => {
      for (const node of nodes) {
        if (node.path === selectedFilePath) return node;
        const child = find(node.children);
        if (child) return child;
      }
      return null;
    };
    return selectedFilePath ? find(tree) : null;
  }, [selectedFilePath, tree]);

  const {
    isLoading: working,
    error: operationError,
    execute: executeEntryMutation,
  } = useAsyncState<void, [EntryDialog]>(
    async (currentDialog) => {
      if (currentDialog.kind === 'move-to-folder') {
        const nextPath = await moveProjectEntry(
          projectPath,
          currentDialog.path,
          currentDialog.destinationPath ?? ''
        );
        remapExpandedEntry(currentDialog.path, nextPath);
        remapSelectedEntry(currentDialog.path, nextPath);
        refreshTree();
        if (currentDialog.destinationPath && !expandedPaths.has(currentDialog.destinationPath))
          expandDirectory(currentDialog.destinationPath);
        showToast('Moved successfully', 'success');
      } else if (currentDialog.kind === 'delete') {
        await deleteProjectEntry(projectPath, currentDialog.path);
        removeExpandedEntry(currentDialog.path);
        if (
          selectedFilePath === currentDialog.path ||
          selectedFilePath?.startsWith(`${currentDialog.path}/`)
        ) {
          clearSelection();
        }
        refreshTree();
        showToast(
          `${currentDialog.isDirectory ? 'Folder' : 'File'} permanently deleted`,
          'success'
        );
      } else if (currentDialog.kind === 'rename') {
        const nextPath = await renameProjectEntry(
          projectPath,
          currentDialog.path,
          currentDialog.name.trim()
        );
        remapExpandedEntry(currentDialog.path, nextPath);
        remapSelectedEntry(currentDialog.path, nextPath);
        refreshTree();
        showToast('Renamed successfully', 'success');
      } else if (currentDialog.kind === 'wrap-in-new-folder') {
        const nextPath = await wrapProjectEntry(
          projectPath,
          currentDialog.path,
          currentDialog.name.trim()
        );
        remapExpandedEntry(currentDialog.path, nextPath);
        remapSelectedEntry(currentDialog.path, nextPath);
        refreshTree();
        const parentPath = nextPath.split('/').slice(0, -1).join('/');
        if (parentPath && !expandedPaths.has(parentPath)) expandDirectory(parentPath);
        showToast('Added to new folder', 'success');
      } else {
        const parentPath =
          currentDialog.isDirectory && currentDialog.path
            ? currentDialog.path
            : currentDialog.path.split('/').slice(0, -1).join('/');
        await createProjectEntry(
          projectPath,
          parentPath,
          currentDialog.name.trim(),
          currentDialog.kind === 'new-folder'
        );
        refreshTree();
        if (parentPath && !expandedPaths.has(parentPath)) expandDirectory(parentPath);
        showToast(`${currentDialog.kind === 'new-file' ? 'File' : 'Folder'} created`, 'success');
      }
    },
    {
      onError: (error) => {
        if (directMutationRef.current) showToast(error.message, 'error');
      },
    }
  );

  const runEntryAction = useCallback(
    async (
      action: FileTreeAction,
      node: FileTreeNode,
      destinationPath?: string,
      dragDrop = false
    ) => {
      if (dialog || workingRef.current) {
        if (dragDrop) {
          const message = 'Finish the current file operation before moving another item.';
          showToast(message, 'error');
          throw new Error(message);
        }
        return;
      }
      if (action === 'open') {
        if (isEntryMovePending(node.path)) return;
        selectFile(node.path);
        onSelectFile(node.path);
        return;
      }
      if (action === 'expand' || action === 'collapse') {
        if (expandedPaths.has(node.path) !== (action === 'expand')) toggleDirectory(node.path);
        return;
      }
      if (action === 'copy-path' || action === 'copy-relative-path') {
        let value = node.path;
        if (action === 'copy-path') {
          try {
            value = await join(projectPath, ...node.path.split('/'));
          } catch (error) {
            showToast(formatCommandError(asCommandError(error)), 'error');
            return;
          }
        }
        if (!(await copy(value))) showToast('Could not copy the path', 'error');
        return;
      }
      if (action === 'reveal') {
        try {
          await revealProjectEntry(projectPath, node.path);
        } catch (error) {
          showToast(formatCommandError(asCommandError(error)), 'error');
        }
        return;
      }
      if (action === 'move-to-folder' && destinationPath !== undefined) {
        if (
          (selectedFilePath === node.path || selectedFilePath?.startsWith(`${node.path}/`)) &&
          (isDirty || isSaving || isLoadingFile)
        ) {
          showToast(
            isDirty
              ? 'Save or discard the selected file’s unsaved changes before moving it.'
              : 'Wait for the selected file to finish loading or saving before moving it.',
            'error'
          );
          if (dragDrop) throw new Error('Save or discard the selected file before moving it.');
          return;
        }
        workingRef.current = true;
        directMutationRef.current = true;
        if (!beginEntryMove(node.path)) {
          const message = isDirty
            ? 'Save or discard the selected file’s unsaved changes before moving it.'
            : 'Wait for the selected file to finish loading or saving before moving it.';
          showToast(message, 'error');
          workingRef.current = false;
          directMutationRef.current = false;
          if (dragDrop) throw new Error(message);
          return;
        }
        let result: void | null;
        try {
          result = await executeEntryMutation({
            kind: 'move-to-folder',
            path: node.path,
            name: '',
            isDirectory: node.isDirectory,
            destinationPath,
          });
        } finally {
          endEntryMove(node.path);
          directMutationRef.current = false;
          workingRef.current = false;
        }
        if (result === null && dragDrop) throw new Error('Could not move this project entry.');
        if (result !== null) setDialog(null);
        return;
      }
      if (
        action !== 'new-file' &&
        action !== 'new-folder' &&
        action !== 'wrap-in-new-folder' &&
        action !== 'rename' &&
        action !== 'delete'
      )
        return;
      const kind = action;
      setActionError(null);
      setHasMutationError(false);
      setDialog({
        kind,
        path: node.path,
        name: kind === 'rename' ? node.name : '',
        isDirectory: node.isDirectory,
      });
    },
    [
      copy,
      dialog,
      expandedPaths,
      executeEntryMutation,
      isDirty,
      isLoadingFile,
      isSaving,
      onSelectFile,
      projectPath,
      selectFile,
      selectedFilePath,
      showToast,
      toggleDirectory,
      beginEntryMove,
      endEntryMove,
      isEntryMovePending,
    ]
  );

  const openRootEntryDialog = (kind: 'new-file' | 'new-folder') => {
    if (dialog || workingRef.current) return;
    setActionError(null);
    setHasMutationError(false);
    setDialog({ kind, path: '', name: '', isDirectory: true });
  };

  const submitEntryDialog = async () => {
    if (!dialog || workingRef.current) return;
    if (dialog.kind !== 'delete' && !dialog.name.trim()) {
      setActionError('Enter a name to continue.');
      return;
    }
    if (
      isDirty &&
      (dialog.kind === 'rename' ||
        dialog.kind === 'delete' ||
        dialog.kind === 'wrap-in-new-folder') &&
      (selectedFilePath === dialog.path || selectedFilePath?.startsWith(`${dialog.path}/`))
    ) {
      setActionError(
        'Save or discard the selected file’s unsaved changes before changing or deleting it.'
      );
      return;
    }
    if (
      (dialog.kind === 'rename' ||
        dialog.kind === 'delete' ||
        dialog.kind === 'wrap-in-new-folder') &&
      (selectedFilePath === dialog.path || selectedFilePath?.startsWith(`${dialog.path}/`)) &&
      (isSaving || isLoadingFile)
    ) {
      setActionError(
        'Wait for the selected file to finish loading or saving before changing or deleting it.'
      );
      return;
    }
    workingRef.current = true;
    setActionError(null);
    const reservesEntry = dialog.kind === 'rename' || dialog.kind === 'wrap-in-new-folder';
    if (reservesEntry && !beginEntryMove(dialog.path)) {
      workingRef.current = false;
      setActionError(
        isDirty
          ? 'Save or discard the selected file’s unsaved changes before changing its location.'
          : 'Wait for the selected file to finish loading or saving before changing its location.'
      );
      return;
    }
    let result: void | null;
    try {
      result = await executeEntryMutation(dialog);
    } finally {
      if (reservesEntry) endEntryMove(dialog.path);
      workingRef.current = false;
    }
    setHasMutationError(result === null);
    if (result !== null) setDialog(null);
  };

  useCommands(() => {
    const commands: Command[] = [];
    if (!visible) return commands;
    if (!selectedNode) {
      commands.push(
        {
          id: 'files.newFile',
          title: 'Create a file in the project root',
          icon: <FileIcon size={14} />,
          category: 'action',
          when: 'project',
          keywords: ['files', 'new', 'create', 'file', 'root'],
          run: () => openRootEntryDialog('new-file'),
        },
        {
          id: 'files.newFolder',
          title: 'Create a folder in the project root',
          icon: <FolderPlusIcon size={14} />,
          category: 'action',
          when: 'project',
          keywords: ['files', 'new', 'create', 'folder', 'root'],
          run: () => openRootEntryDialog('new-folder'),
        }
      );
      return commands;
    }
    if (!selectedNode.isDirectory) {
      commands.push({
        id: 'files.openSelected',
        title: 'Open selected file in Code',
        subtitle: selectedNode.path,
        icon: <ExternalLinkIcon size={14} />,
        category: 'action',
        when: 'project',
        keywords: ['files', 'open', 'code'],
        run: () => runEntryAction('open', selectedNode),
      });
    }
    commands.push(
      {
        id: 'files.copySelectedPath',
        title: 'Copy selected relative path',
        subtitle: selectedNode.path,
        icon: <CopyIcon size={14} />,
        category: 'action',
        when: 'project',
        keywords: ['files', 'copy', 'path'],
        run: () => runEntryAction('copy-relative-path', selectedNode),
      },
      {
        id: 'files.revealSelected',
        title: `Show selected file in ${fileManagerName()}`,
        subtitle: selectedNode.path,
        icon: <ExternalLinkIcon size={14} />,
        category: 'action',
        when: 'project',
        keywords: ['files', 'finder', 'reveal'],
        run: () => runEntryAction('reveal', selectedNode),
      },
      {
        id: 'files.newFile',
        title: 'Create a file here',
        subtitle: selectedNode.isDirectory
          ? selectedNode.path
          : selectedNode.path.split('/').slice(0, -1).join('/') || 'Project root',
        icon: <FolderPlusIcon size={14} />,
        category: 'action',
        when: 'project',
        keywords: ['files', 'new', 'create', 'file'],
        run: () => runEntryAction('new-file', selectedNode),
      },
      {
        id: 'files.newFolder',
        title: 'Create a folder here',
        subtitle: selectedNode.isDirectory
          ? selectedNode.path
          : selectedNode.path.split('/').slice(0, -1).join('/') || 'Project root',
        icon: <CopyIcon size={14} />,
        category: 'action',
        when: 'project',
        keywords: ['files', 'new', 'create', 'folder'],
        run: () => runEntryAction('new-folder', selectedNode),
      },
      {
        id: 'files.wrapInNewFolder',
        title: 'Add selected entry to a new folder',
        subtitle: selectedNode.path,
        icon: <FolderPlusIcon size={14} />,
        category: 'action',
        when: 'project',
        keywords: ['files', 'new', 'create', 'folder', 'wrap', 'move'],
        run: () => runEntryAction('wrap-in-new-folder', selectedNode),
      },
      {
        id: 'files.renameSelected',
        title: 'Rename selected item…',
        subtitle: selectedNode.path,
        icon: <FileIcon size={14} />,
        category: 'action',
        when: 'project',
        keywords: ['files', 'rename', 'name'],
        run: () => runEntryAction('rename', selectedNode),
      }
    );
    return commands;
  }, [openRootEntryDialog, selectedNode, runEntryAction, visible]);
  const filteredTree = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return tree;
    const filterNodes = (nodes: FileTreeNode[]): FileTreeNode[] =>
      nodes.flatMap((node) => {
        if (!node.isDirectory) return node.name.toLowerCase().includes(query) ? [node] : [];
        const children = filterNodes(node.children);
        return children.length > 0 ? [{ ...node, children }] : [];
      });
    return filterNodes(tree);
  }, [searchQuery, tree]);
  const siblingFoldersByEntryPath = useMemo(() => {
    const targets = new Map<string, FileTreeNode[]>();
    const visit = (nodes: FileTreeNode[]) => {
      const siblingFolders = nodes
        .filter((sibling) => sibling.isDirectory)
        .sort((left, right) => left.name.localeCompare(right.name));
      for (const node of nodes) {
        targets.set(node.path, siblingFolders);
        if (node.isDirectory) visit(node.children);
      }
    };
    visit(tree);
    return targets;
  }, [tree]);

  return (
    <DockablePanel
      dock={dock}
      docked={docked}
      visible={visible}
      ariaLabel="Files panel"
      positionKey="filesPanelFloatingPosition"
      sizeKey="filesPanelFloatingSize"
      floatingSize={{ width: 320, height: 520 }}
      initialPosition={() => ({ left: Math.max(24, Math.round(window.innerWidth * 0.7)), top: 96 })}
      surfaceClassName="dockable-panel__surface--files"
    >
      <div className="files-panel">
        <div
          className="terminal-agent-header panel-heading-pair files-panel__header"
          data-dockable-drag-handle
        >
          <span className="panel-heading-pair-title workspace-panel-title">Files</span>
          <span className="files-panel__actions">
            <ToggleButton
              variant="ghost"
              size="compact"
              className="button--icon-only panel-pin-toggle"
              onClick={() => setDocked('files', !docked)}
              title={docked ? 'Unpin — float over the workspace' : 'Pin to the window'}
              aria-label={docked ? 'Unpin Files panel' : 'Pin Files panel to the window'}
              pressed={docked}
              leftIcon={<PinIcon size={13} />}
            />
            <IconButton
              variant="ghost"
              size="compact"
              onClick={onClose}
              title="Close Files panel"
              aria-label="Close Files panel"
              icon={<CloseIcon size={14} />}
            />
          </span>
        </div>
        <div className="files-panel__search-row">
          <SearchField
            value={searchQuery}
            onChange={setSearchQuery}
            aria-label="Search project files"
            placeholder="Search files..."
            autoCorrect="off"
            autoCapitalize="off"
          />
          <IconButton
            variant="ghost"
            size="compact"
            onClick={refreshTree}
            title="Refresh file tree"
            aria-label="Refresh file tree"
            icon={<ResetIcon size={14} />}
          />
          <IconButton
            variant="ghost"
            size="compact"
            onClick={hasExpandedDirectories ? collapseAllDirectories : expandAllDirectories}
            title={hasExpandedDirectories ? 'Collapse all folders' : 'Expand all folders'}
            aria-label={hasExpandedDirectories ? 'Collapse all folders' : 'Expand all folders'}
            disabled={!hasDirectories || isLoadingTree}
            icon={
              hasExpandedDirectories ? (
                <ContractVerticalIcon size={14} />
              ) : (
                <ExpandVerticalIcon size={14} />
              )
            }
          />
        </div>
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              className="files-panel__content"
              data-files-tree-body
              ref={bodyRef}
              role="region"
              aria-label="Project files"
              tabIndex={0}
              onKeyDown={(event) => {
                if (
                  event.target !== event.currentTarget ||
                  (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))
                )
                  return;
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                event.currentTarget.dispatchEvent(
                  new MouseEvent('contextmenu', {
                    bubbles: true,
                    clientX: rect.left,
                    clientY: rect.top,
                  })
                );
              }}
            >
              {isLoadingTree ? (
                <div className="files-panel__loading">
                  <Spinner size="sm" />
                </div>
              ) : treeError ? (
                <div className="files-panel__error">
                  <span>Failed to load files</span>
                  <Button variant="secondary" size="compact" onClick={refreshTree}>
                    Retry
                  </Button>
                </div>
              ) : filteredTree.length === 0 ? (
                <div className="files-panel__empty">
                  {searchQuery.trim() ? 'No matching files' : 'No files found'}
                </div>
              ) : (
                <FileTree
                  nodes={filteredTree}
                  expandedPaths={expandedPaths}
                  selectedFilePath={selectedFilePath}
                  onToggleDirectory={toggleDirectory}
                  onSelectFile={(path) => {
                    if (isEntryMovePending(path)) return;
                    selectFile(path);
                    onSelectFile(path);
                  }}
                  onEntryAction={(action, node, destinationPath) => {
                    void runEntryAction(action, node, destinationPath);
                  }}
                  onDropEntry={(node, destinationPath) =>
                    runEntryAction('move-to-folder', node, destinationPath, true)
                  }
                  siblingFoldersByEntryPath={siblingFoldersByEntryPath}
                />
              )}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent aria-label="Files list actions">
            <ContextMenuItem onSelect={() => openRootEntryDialog('new-file')}>
              <FileIcon size={14} />
              New File…
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => openRootEntryDialog('new-folder')}>
              <FolderPlusIcon size={14} />
              New Folder…
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </div>
      {dialog && (
        <ModalFrame
          isOpen
          onClose={() => !working && setDialog(null)}
          title={
            dialog.kind === 'delete'
              ? `Delete ${dialog.isDirectory ? 'folder' : 'file'}?`
              : dialog.kind === 'rename'
                ? 'Rename entry'
                : dialog.kind === 'new-file'
                  ? 'New file'
                  : dialog.kind === 'wrap-in-new-folder'
                    ? 'Add to new folder'
                    : 'New folder'
          }
          dismissable={!working}
        >
          <div className="files-panel__entry-dialog">
            {dialog.kind === 'delete' ? (
              <p>
                <strong>{dialog.path}</strong> will be permanently deleted. This cannot be undone.
              </p>
            ) : (
              <TextField
                aria-label="Entry name"
                autoFocus
                disabled={working}
                value={dialog.name}
                onChange={(event) => setDialog({ ...dialog, name: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void submitEntryDialog();
                }}
                placeholder="Name"
              />
            )}
            {(actionError || (hasMutationError && operationError?.message)) && (
              <p role="alert" className="files-panel__action-error">
                {actionError ?? operationError?.message}
              </p>
            )}
            <div className="modal-actions">
              <Button variant="secondary" disabled={working} onClick={() => setDialog(null)}>
                Cancel
              </Button>
              <Button
                variant={dialog.kind === 'delete' ? 'danger' : 'primary'}
                disabled={working || (dialog.kind !== 'delete' && !dialog.name.trim())}
                onClick={() => void submitEntryDialog()}
              >
                {working
                  ? 'Working…'
                  : dialog.kind === 'delete'
                    ? 'Delete permanently'
                    : dialog.kind === 'rename'
                      ? 'Rename'
                      : dialog.kind === 'wrap-in-new-folder'
                        ? 'Move into folder'
                        : 'Create'}
              </Button>
            </div>
          </div>
        </ModalFrame>
      )}
    </DockablePanel>
  );
}
