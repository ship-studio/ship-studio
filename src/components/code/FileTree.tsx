/**
 * Recursive file tree component for the code browser.
 *
 * Renders a tree of directories and files with expand/collapse,
 * selection highlighting, and sorted display (directories first).
 */

import { Fragment, useCallback, useMemo, useSyncExternalStore } from 'react';
import type { FileTreeNode } from '../../lib/code';
import { DragSortItem, DragSortScope, DragSortTarget } from '../primitives/DragSort';
import { useDragSortItemContext } from '../../hooks/useDragSortItem';
import { useDragSortContext } from '../../contexts/dragSortContextValue';
import type {
  DragSortMove,
  DragSortPlacement,
  DragSortPoint,
  DragSortTarget as DragSortCollisionTarget,
  DragSortValidator,
} from '../../lib/drag-sort/types';
import { projectFlatOrder } from '../../lib/drag-sort/reorder';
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
const BOUNDARY_ID_PREFIX = '\0files-boundary:';
function boundaryId(path: string): string {
  return `${BOUNDARY_ID_PREFIX}${path}`;
}
function isBoundaryId(id: string | number | undefined): id is string {
  return typeof id === 'string' && id.startsWith(BOUNDARY_ID_PREFIX);
}
function boundaryEntryPath(id: string): string {
  return id.slice(BOUNDARY_ID_PREFIX.length);
}

function useFilesDropPlacement(id: string | number, isDirectory = false) {
  const { manager } = useDragSortContext();
  const getSnapshot = useCallback(() => {
    const snapshot = manager.getSnapshot();
    return snapshot.targetId === id && snapshot.invalidReason === null
      ? snapshot.input === 'keyboard' && isDirectory
        ? 'inside'
        : (snapshot.placement ?? '')
      : '';
  }, [id, isDirectory, manager]);
  return useSyncExternalStore(manager.subscribe, getSnapshot, () => '');
}

function usePointerDragActive() {
  const { manager } = useDragSortContext();
  const getSnapshot = useCallback(() => manager.getSnapshot().input === 'pointer', [manager]);
  return useSyncExternalStore(manager.subscribe, getSnapshot, () => false);
}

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
  const { nodesByPath, sortIndexByPath, boundaryDestinationById } = useMemo(() => {
    const byPath = new Map<string, FileTreeNode>();
    const indexByPath = new Map<string, number>();
    const boundaryDestinations = new Map<string, string>();
    let index = 1;
    const visit = (items: FileTreeNode[], parent: string) => {
      for (const item of items) {
        byPath.set(item.path, item);
        const itemIndex = index++;
        indexByPath.set(item.path, itemIndex);
        boundaryDestinations.set(boundaryId(item.path), parent);
        visit(item.children, item.path);
      }
    };
    visit(nodes, '');
    return {
      nodesByPath: byPath,
      sortIndexByPath: indexByPath,
      boundaryDestinationById: boundaryDestinations,
    };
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
      if (isBoundaryId(targetId)) {
        if (context.input !== 'pointer') {
          return {
            allowed: false,
            reason: 'Use pointer dragging to move an item to the project root.',
          };
        }
        const destinationPath = boundaryDestinationById.get(targetId);
        if (destinationPath === undefined || destinationPath === source.path) {
          return { allowed: false, reason: 'This item is already in that folder.' };
        }
        if (source.isDirectory && destinationPath.startsWith(`${source.path}/`)) {
          return { allowed: false, reason: 'An item cannot be moved into its own descendant.' };
        }
        return { allowed: true };
      }
      if (target && !target.isDirectory) {
        if (context.input !== 'pointer') {
          return {
            allowed: false,
            reason: 'Files are insertion targets for pointer dragging only.',
          };
        }
        if (source.isDirectory && target.path.startsWith(`${source.path}/`)) {
          return { allowed: false, reason: 'An item cannot be moved into its own descendant.' };
        }
        return { allowed: true };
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
      if (context.input === 'keyboard' && sourceParent === target.path) {
        return { allowed: false, reason: 'This item is already in that folder.' };
      }
      return { allowed: true };
    },
    [boundaryDestinationById, nodesByPath]
  );

  const handleMove = (move: DragSortMove) => {
    const source = nodesByPath.get(String(move.activeId));
    const targetId = move.targetId;
    if (!source || targetId === undefined) return;
    const targetNode = nodesByPath.get(String(targetId));
    const targetPath =
      targetId === ROOT_DROP_TARGET_ID
        ? ''
        : isBoundaryId(targetId)
          ? boundaryDestinationById.get(targetId)
          : targetNode?.isDirectory
            ? targetNode.path
            : targetNode && !targetNode.isDirectory
              ? targetNode.path.split('/').slice(0, -1).join('/')
              : undefined;
    if (targetPath === undefined) {
      throw new Error('The selected file destination is no longer available.');
    }
    // Same-folder drops acknowledge the target without moving or reordering.
    if (source.path.split('/').slice(0, -1).join('/') === targetPath) return;
    return onDropEntry(source, targetPath);
  };

  const placementForTarget = (
    target: DragSortCollisionTarget,
    point: DragSortPoint,
    _axis: 'vertical' | 'horizontal'
  ): DragSortPlacement => {
    if (target.id === ROOT_DROP_TARGET_ID) return 'inside';
    if (isBoundaryId(target.id)) return 'after';
    const targetNode = nodesByPath.get(String(target.id));
    if (targetNode?.isDirectory) return 'inside';
    return point.y < target.rect.top + target.rect.height / 2 ? 'before' : 'after';
  };

  const projectFileOrder = useCallback(
    (
      order: readonly (string | number)[],
      activeId: string | number,
      targetId: string | number,
      placement: DragSortPlacement
    ) =>
      placement === 'inside' ||
      (Boolean(nodesByPath.get(String(targetId))) &&
        !nodesByPath.get(String(targetId))?.isDirectory &&
        !isBoundaryId(targetId))
        ? [...order]
        : projectFlatOrder(order, activeId, targetId, placement),
    [nodesByPath]
  );

  const hasProjectedMove = useCallback(
    (activeId: string | number, targetId: string | number, placement: DragSortPlacement) => {
      const target = nodesByPath.get(String(targetId));
      return Boolean(
        nodesByPath.has(String(activeId)) &&
        (targetId === ROOT_DROP_TARGET_ID ||
          isBoundaryId(targetId) ||
          (target && !target.isDirectory)) &&
        (placement === 'inside' || placement === 'after' || placement === 'before')
      );
    },
    [nodesByPath]
  );

  const isPartOfActiveMove = useCallback((activeId: string | number, itemId: string | number) => {
    if (typeof activeId !== 'string' || typeof itemId !== 'string') return false;
    const itemPath = isBoundaryId(itemId) ? boundaryEntryPath(itemId) : itemId;
    return itemPath.startsWith(`${activeId}/`);
  }, []);
  const rootDropIndex = sortIndexByPath.size + 1;

  return (
    <DragSortScope
      label="Project files"
      collision="containment"
      canMove={canMove}
      onMove={handleMove}
      placementForTarget={placementForTarget}
      projectOrder={projectFileOrder}
      hasProjectedMove={hasProjectedMove}
      settleOverlayAtPointer
      isPartOfActiveMove={isPartOfActiveMove}
    >
      <div className="file-tree-root" role={level === 0 ? 'tree' : 'group'}>
        <div className="file-tree-nodes" role="group">
          {nodes.map((node, index) => (
            <Fragment key={node.path}>
              <FileInsertionBoundary id={boundaryId(node.path)} path={node.path} index={index} />
              <FileTreeItem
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
            </Fragment>
          ))}
        </div>
        <DragSortItem
          id={ROOT_DROP_TARGET_ID}
          group="files"
          index={rootDropIndex}
          label="Project root"
          disabled
          showTargetIndicator
          collisionPriority={-1}
        >
          <FileRootDropTarget />
        </DragSortItem>
      </div>
    </DragSortScope>
  );
}

function FileInsertionBoundary({ id, path, index }: { id: string; path: string; index: number }) {
  return (
    <DragSortItem
      id={id}
      group="files"
      index={index}
      label="Project root insertion point"
      disabled
      targetOnly
      collisionPriority={2}
      className="file-tree-insertion-anchor"
      aria-hidden="true"
      data-file-boundary-path={path}
    >
      <FileRootBoundaryTarget />
    </DragSortItem>
  );
}

function FileRootBoundaryTarget() {
  const { id } = useDragSortItemContext();
  const activePlacement = useFilesDropPlacement(id);

  return (
    <DragSortTarget
      className="file-tree-insertion-anchor-target"
      data-files-drop-placement={activePlacement || undefined}
    />
  );
}

function FileRootDropTarget() {
  const activePlacement = useFilesDropPlacement(ROOT_DROP_TARGET_ID);
  return (
    <DragSortTarget
      className="file-tree-root-drop-target"
      data-files-drop-placement={activePlacement || undefined}
    />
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
  const { manager } = useDragSortContext();
  const activePlacement = useFilesDropPlacement(node.path, node.isDirectory);
  const pointerDragActive = usePointerDragActive();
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
      targetDisabled={!node.isDirectory && !pointerDragActive}
      collisionPriority={!node.isDirectory ? 3 : undefined}
      showTargetIndicator
      collapseWhenDragging
      overlay={
        <div
          className={`file-tree-item file-tree-drag-preview${isSelected ? ' selected' : ''}`}
          style={{ paddingLeft: `calc(var(--spacing-sm) + ${level} * var(--spacing-md))` }}
        >
          <FileTreeRowContents node={node} isExpanded={isExpanded} />
        </div>
      }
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
          const snapshot = manager.getSnapshot();
          if (snapshot.activeId === node.path && snapshot.input === 'keyboard') return;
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
      <DragSortTarget
        className="file-tree-item-drop-target"
        data-files-drop-placement={activePlacement || undefined}
        data-file-row={!node.isDirectory ? '' : undefined}
      >
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              className={`file-tree-item ${isSelected ? 'selected' : ''}`}
              style={{ paddingLeft: `calc(var(--spacing-sm) + ${level} * var(--spacing-md))` }}
              onClick={handleClick}
            >
              <FileTreeRowContents node={node} isExpanded={isExpanded} />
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
          {node.children.map((child, index) => (
            <Fragment key={child.path}>
              <FileInsertionBoundary id={boundaryId(child.path)} path={child.path} index={index} />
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
            </Fragment>
          ))}
        </div>
      )}
    </DragSortItem>
  );
}

function FileTreeRowContents({ node, isExpanded }: { node: FileTreeNode; isExpanded: boolean }) {
  return (
    <>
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
    </>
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
      <ContextMenuItem key={folder.path} onSelect={() => onMove(folder.path)}>
        <FolderIcon size={14} />
        <span className="file-tree-context-menu__folder-name">{folder.name}</span>
      </ContextMenuItem>
    ));
}
