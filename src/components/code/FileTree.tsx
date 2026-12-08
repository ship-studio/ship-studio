/**
 * Recursive file tree component for the code browser.
 *
 * Renders a tree of directories and files with expand/collapse,
 * selection highlighting, and sorted display (directories first).
 */

import { useCallback, useMemo } from 'react';
import type { FileTreeNode } from '../../lib/code';
import { DragSortItem, DragSortScope, DragSortTarget } from '../primitives/DragSort';
import type {
  DragSortMove,
  DragSortPlacement,
  DragSortPoint,
  DragSortTarget as DragSortCollisionTarget,
  DragSortValidator,
} from '../../lib/drag-sort/types';
import { fileManagerName } from '../../lib/setup';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSubmenu,
  ContextMenuTrigger,
} from '../primitives/ContextMenu';
import {
  CopyIcon,
  ChevronRightIcon,
  EditIcon,
  ExternalLinkIcon,
  FileIcon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  MoveToFolderIcon,
  TrashIcon,
} from '@/components/icons';

const TEXT_FILE_EXTENSIONS = new Set(['.md', '.mdx', '.txt']);
const EMPTY_SIBLING_FOLDERS = new Map<string, FileTreeNode[]>();
const ROOT_DROP_TARGET_ID = -1;

interface FileTreeProps {
  nodes: FileTreeNode[];
  expandedPaths: Set<string>;
  selectedFilePath: string | null;
  onToggleDirectory: (path: string) => void;
  onSelectFile: (path: string) => void;
  onEntryAction: (action: FileTreeAction, node: FileTreeNode, destinationPath?: string) => void;
  onDropEntry: (node: FileTreeNode, destinationPath: string) => Promise<void>;
  siblingFoldersByEntryPath?: Map<string, FileTreeNode[]>;
  level?: number;
}

export type FileTreeAction =
  | 'open'
  | 'expand'
  | 'collapse'
  | 'reveal'
  | 'copy-path'
  | 'copy-relative-path'
  | 'new-file'
  | 'new-folder'
  | 'wrap-in-new-folder'
  | 'move-to-folder'
  | 'rename'
  | 'delete';

function isTextFile(name: string): boolean {
  const dotIndex = name.lastIndexOf('.');
  if (dotIndex === -1) return false;
  return TEXT_FILE_EXTENSIONS.has(name.slice(dotIndex).toLowerCase());
}

export function FileTree({
  nodes,
  expandedPaths,
  selectedFilePath,
  onToggleDirectory,
  onSelectFile,
  onEntryAction,
  onDropEntry,
  siblingFoldersByEntryPath = EMPTY_SIBLING_FOLDERS,
  level = 0,
}: FileTreeProps) {
  const { nodesByPath, sortIndexByPath } = useMemo(() => {
    const byPath = new Map<string, FileTreeNode>();
    const indexByPath = new Map<string, number>();
    let index = 1;
    const visit = (items: FileTreeNode[]) => {
      for (const item of items) {
        byPath.set(item.path, item);
        indexByPath.set(item.path, index++);
        visit(item.children);
      }
    };
    visit(nodes);
    return { nodesByPath: byPath, sortIndexByPath: indexByPath };
  }, [nodes]);

  const canMove = useCallback<DragSortValidator>(
    (_destination, context) => {
      const source = nodesByPath.get(String(context.active.id));
      const targetId = context.target?.id;
      const targetPath = String(targetId ?? '');
      const target = nodesByPath.get(targetPath);
      if (!source) return { allowed: false, reason: 'This file is no longer available.' };
      if (targetId === ROOT_DROP_TARGET_ID) {
        const sourceParent = source.path.split('/').slice(0, -1).join('/');
        return sourceParent === ''
          ? { allowed: false, reason: 'This item is already in the project root.' }
          : { allowed: true };
      }
      if (!target?.isDirectory) {
        return { allowed: false, reason: 'Drop items onto a folder to move them.' };
      }
      if (target.path === source.path) {
        return { allowed: false, reason: 'An item cannot be moved into itself.' };
      }
      if (source.isDirectory && target.path.startsWith(`${source.path}/`)) {
        return { allowed: false, reason: 'An item cannot be moved into its own descendant.' };
      }
      const sourceParent = source.path.split('/').slice(0, -1).join('/');
      if (sourceParent === target.path) {
        return { allowed: false, reason: 'This item is already in that folder.' };
      }
      return { allowed: true };
    },
    [nodesByPath]
  );

  const handleMove = (move: DragSortMove) => {
    const source = nodesByPath.get(String(move.activeId));
    if (!source) return;
    const targetId = move.targetId;
    const targetPath = targetId === ROOT_DROP_TARGET_ID ? '' : String(targetId ?? '');
    return onDropEntry(source, targetPath);
  };

  const placementForTarget = (
    target: DragSortCollisionTarget,
    _point: DragSortPoint,
    _axis: 'vertical' | 'horizontal'
  ): DragSortPlacement => {
    const path = String(target.id);
    return target.id === ROOT_DROP_TARGET_ID || nodesByPath.get(path)?.isDirectory
      ? 'inside'
      : 'after';
  };

  return (
    <DragSortScope
      label="Project files"
      collision="containment"
      canMove={canMove}
      onMove={handleMove}
      placementForTarget={placementForTarget}
    >
      <div className="file-tree-root" role={level === 0 ? 'tree' : 'group'}>
        <DragSortItem
          id={ROOT_DROP_TARGET_ID}
          group="files"
          index={0}
          label="Project root"
          disabled
          collisionPriority={-1}
        >
          <DragSortTarget className="file-tree-root-drop-target">
            <div className="file-tree-root-label" role="treeitem" aria-level={1}>
              Project root
            </div>
          </DragSortTarget>
        </DragSortItem>
        <div className="file-tree-nodes" role="group">
          {nodes.map((node) => (
            <FileTreeItem
              key={node.path}
              node={node}
              expandedPaths={expandedPaths}
              selectedFilePath={selectedFilePath}
              onToggleDirectory={onToggleDirectory}
              onSelectFile={onSelectFile}
              onEntryAction={onEntryAction}
              onDropEntry={onDropEntry}
              siblingFoldersByEntryPath={siblingFoldersByEntryPath}
              level={level}
              sortIndex={sortIndexByPath.get(node.path) ?? 0}
              sortIndexByPath={sortIndexByPath}
            />
          ))}
        </div>
      </div>
    </DragSortScope>
  );
}

interface FileTreeItemProps {
  node: FileTreeNode;
  expandedPaths: Set<string>;
  selectedFilePath: string | null;
  onToggleDirectory: (path: string) => void;
  onSelectFile: (path: string) => void;
  onEntryAction: (action: FileTreeAction, node: FileTreeNode, destinationPath?: string) => void;
  onDropEntry: (node: FileTreeNode, destinationPath: string) => Promise<void>;
  siblingFoldersByEntryPath: Map<string, FileTreeNode[]>;
  level: number;
  sortIndex: number;
  sortIndexByPath: Map<string, number>;
}

function FileTreeItem({
  node,
  expandedPaths,
  selectedFilePath,
  onToggleDirectory,
  onSelectFile,
  onEntryAction,
  onDropEntry,
  siblingFoldersByEntryPath,
  level,
  sortIndex,
  sortIndexByPath,
}: FileTreeItemProps) {
  const isExpanded = expandedPaths.has(node.path);
  const isSelected = node.path === selectedFilePath;

  const handleClick = () => {
    if (node.isDirectory) {
      onToggleDirectory(node.path);
    } else {
      onSelectFile(node.path);
    }
  };

  return (
    <DragSortItem
      id={node.path}
      group="files"
      index={sortIndex}
      label={node.name}
      activation="item"
      targetDisabled={!node.isDirectory}
      showTargetIndicator
      role="treeitem"
      aria-label={node.name}
      aria-expanded={node.isDirectory ? isExpanded : undefined}
      aria-selected={isSelected}
      onClick={(event) => {
        if (event.target === event.currentTarget) handleClick();
      }}
      onContextMenu={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        event.stopPropagation();
        const row = event.currentTarget.querySelector('[data-context-menu-trigger]');
        row?.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            clientX: event.clientX,
            clientY: event.clientY,
          })
        );
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          handleClick();
          return;
        }
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        const row = event.currentTarget.querySelector('[data-context-menu-trigger]');
        row?.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            clientX: rect.left,
            clientY: rect.bottom,
          })
        );
      }}
    >
      <DragSortTarget className="file-tree-item-drop-target">
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              className={`file-tree-item ${isSelected ? 'selected' : ''}`}
              style={{ paddingLeft: `calc(var(--spacing-sm) + ${level} * var(--spacing-md))` }}
              onClick={handleClick}
              title={node.path}
            >
              <span
                className={`file-tree-chevron${node.isDirectory && isExpanded ? ' expanded' : ''}`}
                aria-hidden="true"
              >
                {node.isDirectory && <ChevronRightIcon size={12} />}
              </span>
              <span className="file-tree-icon">
                {node.isDirectory ? (
                  isExpanded ? (
                    <FolderOpenIcon size={14} />
                  ) : (
                    <FolderIcon size={14} />
                  )
                ) : isTextFile(node.name) ? (
                  <FileTextIcon size={14} />
                ) : (
                  <FileIcon size={14} />
                )}
              </span>
              <span className="file-tree-name">{node.name}</span>
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent aria-label={`${node.name} actions`}>
            {!node.isDirectory && (
              <ContextMenuItem onSelect={() => onEntryAction('open', node)}>
                <ExternalLinkIcon size={14} />
                Open in Code
              </ContextMenuItem>
            )}
            {node.isDirectory && (
              <ContextMenuItem
                onSelect={() => onEntryAction(isExpanded ? 'collapse' : 'expand', node)}
              >
                {isExpanded ? <FolderOpenIcon size={14} /> : <FolderIcon size={14} />}
                {isExpanded ? 'Collapse folder' : 'Expand folder'}
              </ContextMenuItem>
            )}
            <ContextMenuItem onSelect={() => onEntryAction('reveal', node)}>
              <ExternalLinkIcon size={14} />
              Show in {fileManagerName()}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => onEntryAction('copy-path', node)}>
              <CopyIcon size={14} />
              Copy Path
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => onEntryAction('copy-relative-path', node)}>
              <CopyIcon size={14} />
              Copy Relative Path
            </ContextMenuItem>
            <ContextMenuSeparator />
            {node.isDirectory && (
              <>
                <ContextMenuItem onSelect={() => onEntryAction('new-file', node)}>
                  <FileIcon size={14} />
                  New File…
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => onEntryAction('new-folder', node)}>
                  <FolderPlusIcon size={14} />
                  New Folder…
                </ContextMenuItem>
              </>
            )}
            <ContextMenuItem onSelect={() => onEntryAction('wrap-in-new-folder', node)}>
              <FolderPlusIcon size={14} />
              Add to New Folder…
            </ContextMenuItem>
            <ContextMenuSubmenu
              label={
                <>
                  <MoveToFolderIcon size={14} />
                  Move to Folder…
                </>
              }
              aria-label={`Move ${node.name} to folder`}
              disabled={
                (siblingFoldersByEntryPath.get(node.path)?.length ?? 0) -
                  (node.isDirectory ? 1 : 0) ===
                0
              }
            >
              <FolderMoveTargets
                folders={siblingFoldersByEntryPath.get(node.path) ?? []}
                entryPath={node.path}
                onMove={(destinationPath) => onEntryAction('move-to-folder', node, destinationPath)}
              />
            </ContextMenuSubmenu>
            <ContextMenuItem onSelect={() => onEntryAction('rename', node)}>
              <EditIcon size={14} />
              Rename…
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem variant="destructive" onSelect={() => onEntryAction('delete', node)}>
              <TrashIcon size={14} />
              Delete…
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </DragSortTarget>
      {node.isDirectory && isExpanded && node.children.length > 0 && (
        <div className="file-tree-nodes" role="group">
          {node.children.map((child) => (
            <FileTreeItem
              key={child.path}
              node={child}
              expandedPaths={expandedPaths}
              selectedFilePath={selectedFilePath}
              onToggleDirectory={onToggleDirectory}
              onSelectFile={onSelectFile}
              onEntryAction={onEntryAction}
              onDropEntry={onDropEntry}
              siblingFoldersByEntryPath={siblingFoldersByEntryPath}
              level={level + 1}
              sortIndex={sortIndexByPath.get(child.path) ?? 0}
              sortIndexByPath={sortIndexByPath}
            />
          ))}
        </div>
      )}
    </DragSortItem>
  );
}

function FolderMoveTargets({
  folders,
  entryPath,
  onMove,
}: {
  folders: FileTreeNode[];
  entryPath: string;
  onMove: (path: string) => void;
}) {
  return folders
    .filter((folder) => folder.path !== entryPath)
    .map((folder) => (
      <ContextMenuItem key={folder.path} title={folder.name} onSelect={() => onMove(folder.path)}>
        <FolderIcon size={14} />
        <span className="file-tree-context-menu__folder-name">{folder.name}</span>
      </ContextMenuItem>
    ));
}
