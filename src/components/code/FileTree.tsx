/**
 * Recursive file tree component for the code browser.
 *
 * Renders a tree of directories and files with expand/collapse,
 * selection highlighting, and sorted display (directories first).
 */

import type { FileTreeNode } from '../../lib/code';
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

interface FileTreeProps {
  nodes: FileTreeNode[];
  expandedPaths: Set<string>;
  selectedFilePath: string | null;
  onToggleDirectory: (path: string) => void;
  onSelectFile: (path: string) => void;
  onEntryAction: (action: FileTreeAction, node: FileTreeNode, destinationPath?: string) => void;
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
  siblingFoldersByEntryPath = EMPTY_SIBLING_FOLDERS,
  level = 0,
}: FileTreeProps) {
  return (
    <div className="file-tree-nodes" role={level === 0 ? 'tree' : 'group'}>
      {nodes.map((node) => (
        <FileTreeItem
          key={node.path}
          node={node}
          expandedPaths={expandedPaths}
          selectedFilePath={selectedFilePath}
          onToggleDirectory={onToggleDirectory}
          onSelectFile={onSelectFile}
          onEntryAction={onEntryAction}
          siblingFoldersByEntryPath={siblingFoldersByEntryPath}
          level={level}
        />
      ))}
    </div>
  );
}

interface FileTreeItemProps {
  node: FileTreeNode;
  expandedPaths: Set<string>;
  selectedFilePath: string | null;
  onToggleDirectory: (path: string) => void;
  onSelectFile: (path: string) => void;
  onEntryAction: (action: FileTreeAction, node: FileTreeNode, destinationPath?: string) => void;
  siblingFoldersByEntryPath: Map<string, FileTreeNode[]>;
  level: number;
}

function FileTreeItem({
  node,
  expandedPaths,
  selectedFilePath,
  onToggleDirectory,
  onSelectFile,
  onEntryAction,
  siblingFoldersByEntryPath,
  level,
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
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          type="button"
          className={`file-tree-item ${isSelected ? 'selected' : ''}`}
          style={{ paddingLeft: `calc(var(--spacing-sm) + ${level} * var(--spacing-md))` }}
          onClick={handleClick}
          onKeyDown={(event) => {
            if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            event.currentTarget.dispatchEvent(
              new MouseEvent('contextmenu', {
                bubbles: true,
                clientX: rect.left,
                clientY: rect.bottom,
              })
            );
          }}
          title={node.path}
          role="treeitem"
          aria-expanded={node.isDirectory ? isExpanded : undefined}
          aria-selected={isSelected}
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
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent aria-label={`${node.name} actions`}>
        {!node.isDirectory && (
          <ContextMenuItem onSelect={() => onEntryAction('open', node)}>
            <ExternalLinkIcon size={14} />
            Open in Code
          </ContextMenuItem>
        )}
        {node.isDirectory && (
          <ContextMenuItem onSelect={() => onEntryAction(isExpanded ? 'collapse' : 'expand', node)}>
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
            (siblingFoldersByEntryPath.get(node.path)?.length ?? 0) - (node.isDirectory ? 1 : 0) ===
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
      {node.isDirectory && isExpanded && node.children.length > 0 && (
        <FileTree
          nodes={node.children}
          expandedPaths={expandedPaths}
          selectedFilePath={selectedFilePath}
          onToggleDirectory={onToggleDirectory}
          onSelectFile={onSelectFile}
          onEntryAction={onEntryAction}
          siblingFoldersByEntryPath={siblingFoldersByEntryPath}
          level={level + 1}
        />
      )}
    </ContextMenu>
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
