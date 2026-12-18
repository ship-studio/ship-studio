/**
 * ProjectTableView — dense row view for projects with multi-select support.
 *
 * @module components/ProjectTableView
 */

import {
  useEffect,
  useRef,
  type CSSProperties,
  type PointerEvent,
  type MouseEvent,
  type KeyboardEvent,
  type DragEvent,
  type RefObject,
} from 'react';
import type { DashboardProject } from '../../lib/project';
import type { FolderInfo } from '../../lib/folders';
import {
  ArrowLeftIcon,
  ArrowUpIcon,
  BranchIcon,
  CodeIcon,
  EditIcon,
  TrashIcon,
} from '@/components/icons';
import { ProjectCardMenu } from './ProjectCardMenu';
import { PixelLoader } from '../primitives/PixelLoader';
import { Dropdown, DropdownItem } from '../primitives/Dropdown';
import { IconButton } from '../primitives/IconButton';
import { FOLDER_COLORS, FOLDER_ICONS } from './folderAppearance';
import { FolderArtwork } from './FolderArtwork';
import type { ProjectGridItem, ProjectGridProject } from './projectGridNavigation';

interface ProjectTableViewProps {
  items: ProjectGridItem[];
  searchQuery: string;
  currentFolderId: string | null;
  currentFolder: FolderInfo | null;
  parentFolder: FolderInfo | null;
  gridRef: RefObject<HTMLDivElement | null>;
  onGridPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onGridClickCapture: (event: MouseEvent<HTMLDivElement>) => void;
  onGridKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onGridDragStart: (event: DragEvent<HTMLDivElement>) => void;
  onGridLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => void;
  activePath: string | null;
  activeMode: 'pointer' | 'keyboard' | null;
  targetFolderId: string | null;
  targetRoot: boolean;
  canReorder: boolean;
  canDrag: boolean;
  isNavigatingFolder: boolean;
  isAway: (item: ProjectGridItem) => boolean;
  folderNavigationPhase: string | null;
  onOpenFolder: (folderId: string) => Promise<void>;
  onNavigateUp: () => Promise<void>;
  onRenameFolder: (folder: FolderInfo) => void;
  onDeleteFolder: (folder: FolderInfo) => void;
  onMoveFolder?: (folderId: string, parentId: string | null) => Promise<void>;
  selectedProjectPaths: ReadonlySet<string>;
  selectedFolderIds: ReadonlySet<string>;
  allVisibleSelected: boolean;
  someVisibleSelected: boolean;

  onSelectAllVisible: (selected: boolean) => void;
  onToggleProjectSelection: (projectPath: string) => void;
  onToggleFolderSelection: (folderId: string) => void;
  onSelectProject: (project: ProjectGridProject) => void;
  onOpenProjectSettings: (project: DashboardProject) => void;
  onDeleteProject: (project: DashboardProject) => void;
  onRenameProject: (project: DashboardProject) => void;
  onToggleMainBranchWarning: (projectPath: string, hidden: boolean) => void;
  onOpenMoveModal: (project: DashboardProject) => void;
  onOpenMoveWorkspaceModal: (project: DashboardProject) => void;
  onExportAsTemplate: (projectPath: string) => void;
  onUploadThumbnail: (project: DashboardProject) => void;
  /** Regenerate a project's thumbnail. */
  onRegenerateThumbnail?: (projectPath: string, projectName: string) => void;
  /** Project path currently being captured, if any. */
  regeneratingThumbnailProjectPath?: string | null;
  onRemoveProject: (project: DashboardProject) => void;

  pinnedSet?: ReadonlySet<string>;
  onTogglePin?: (projectPath: string, pinned: boolean) => void | Promise<void>;
}

function formatLastOpened(timestamp: number | null): string {
  if (!timestamp) return 'Never opened';

  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: new Date(timestamp).getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
  }).format(new Date(timestamp));
}

function formatChanges(count: number | null): string {
  if (count === null) return 'Unknown';
  if (count === 0) return 'Clean';
  return `${count} uncommitted`;
}

/**
 * Renders projects in list/table form with row selection and existing project actions.
 * @param props - Projects, selection state, and dashboard action callbacks.
 */
export function ProjectTableView({
  items,
  searchQuery,
  currentFolderId,
  currentFolder,
  parentFolder,
  gridRef,
  onGridPointerDown,
  onGridClickCapture,
  onGridKeyDown,
  onGridDragStart,
  onGridLostPointerCapture,
  activePath,
  activeMode,
  targetFolderId,
  targetRoot,
  canReorder,
  canDrag,
  isNavigatingFolder,
  isAway,
  folderNavigationPhase,
  onOpenFolder,
  onNavigateUp,
  onRenameFolder,
  onDeleteFolder,
  onMoveFolder,
  selectedProjectPaths,
  selectedFolderIds,
  allVisibleSelected,
  someVisibleSelected,
  onSelectAllVisible,
  onToggleProjectSelection,
  onToggleFolderSelection,
  onSelectProject,
  onOpenProjectSettings,
  onDeleteProject,
  onRenameProject,
  onToggleMainBranchWarning,
  onOpenMoveModal,
  onOpenMoveWorkspaceModal,
  onExportAsTemplate,
  onUploadThumbnail,
  onRegenerateThumbnail,
  regeneratingThumbnailProjectPath,
  onRemoveProject,
  pinnedSet,
  onTogglePin,
}: ProjectTableViewProps) {
  const selectAllRef = useRef<HTMLInputElement>(null);
  const projects = items.flatMap((item) => (item.kind === 'project' ? [item.project] : []));
  const selectableFolderCount = items.filter(
    (item) => item.kind === 'folder' && item.folder.id !== currentFolderId
  ).length;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected && !allVisibleSelected;
    }
  }, [allVisibleSelected, someVisibleSelected]);

  return (
    <div
      className={`project-table ${selectedProjectPaths.size > 0 || selectedFolderIds.size > 0 ? 'has-selection' : ''}`}
      ref={gridRef}
      data-folder-grid-phase={folderNavigationPhase ?? undefined}
      aria-busy={isNavigatingFolder || undefined}
      role="table"
      aria-label="Projects"
      onPointerDown={onGridPointerDown}
      onClickCapture={onGridClickCapture}
      onKeyDown={onGridKeyDown}
      onDragStart={onGridDragStart}
      onLostPointerCapture={onGridLostPointerCapture}
    >
      <div className="project-table-row project-table-header" role="row">
        <div className="project-table-select-cell" role="columnheader">
          <label aria-label="Select all visible folders and projects">
            <input
              ref={selectAllRef}
              type="checkbox"
              checked={allVisibleSelected}
              disabled={isNavigatingFolder || projects.length + selectableFolderCount === 0}
              onChange={(event) => onSelectAllVisible(event.target.checked)}
            />
          </label>
        </div>
        <span className="project-table-heading" role="columnheader">
          Name
        </span>
        <span className="project-table-heading" role="columnheader">
          Branch
        </span>
        <span className="project-table-heading" role="columnheader">
          Changes
        </span>
        <span
          className="project-table-heading project-table-last-opened-heading"
          role="columnheader"
        >
          Last Opened
        </span>
        <span
          className="project-table-heading project-table-actions-heading"
          role="columnheader"
          aria-label="Actions"
        />
      </div>

      {items.map((item) => {
        const isFolder = item.kind === 'folder';
        const project = isFolder ? null : item.project;
        const folder = isFolder ? item.folder : null;
        const isCurrentAnchor = Boolean(folder && folder.id === currentFolderId);
        const itemName = folder?.name ?? project?.name ?? '';
        const isAwayItem = isAway(item);
        const isTransitionHidden = isAwayItem || (isNavigatingFolder && !isCurrentAnchor);
        const canDragItem =
          !isCurrentAnchor &&
          !isNavigatingFolder &&
          (canReorder || (isFolder ? Boolean(onMoveFolder) : canDrag));
        const sharedItemProps = {
          'data-project-grid-item': isCurrentAnchor ? undefined : 'true',
          'data-project-grid-key': item.key,
          'data-project-grid-name': itemName,
          'data-folder-grid-away': isAwayItem ? 'true' : undefined,
          'data-project-grid-draggable': canDragItem ? 'true' : undefined,
          'aria-hidden': isTransitionHidden ? true : undefined,
          inert: isTransitionHidden ? true : undefined,
          role: 'row' as const,
          tabIndex: canReorder && !isCurrentAnchor ? 0 : undefined,
          'aria-label':
            canReorder && !isCurrentAnchor
              ? `Move ${itemName}. Press Space or Enter to pick up, use arrow keys to move, then press Space or Enter to drop.`
              : undefined,
          'aria-roledescription':
            canReorder && !isCurrentAnchor ? `sortable ${item.kind}` : undefined,
          'data-project-grid-drag-mode':
            activePath === item.key ? (activeMode ?? undefined) : undefined,
          'data-project-grid-dragging':
            activePath === item.key && activeMode === 'pointer' ? 'true' : undefined,
        };

        if (folder) {
          const isSelected = selectedFolderIds.has(folder.id);
          const color =
            folder.color && Object.keys(FOLDER_COLORS).includes(folder.color)
              ? FOLDER_COLORS[folder.color as keyof typeof FOLDER_COLORS]
              : undefined;
          const FolderGlyph =
            folder.icon && Object.keys(FOLDER_ICONS).includes(folder.icon)
              ? FOLDER_ICONS[folder.icon as keyof typeof FOLDER_ICONS]
              : undefined;
          const appearanceStyle = color
            ? ({ '--folder-color': color } as CSSProperties)
            : undefined;
          const rootTarget = isCurrentAnchor && targetRoot && activePath !== null;

          return (
            <div
              {...sharedItemProps}
              key={item.key}
              className={`project-table-row project-table-folder-row project-grid-drag-folder${color ? ' folder-card--tinted' : ''}${isSelected ? ' is-selected' : ''}`}
              style={appearanceStyle}
              data-project-grid-kind="folder"
              data-project-grid-folder={isCurrentAnchor ? undefined : 'true'}
              data-project-grid-folder-id={folder.id}
              data-project-grid-folder-name={folder.name}
              data-project-grid-drop-target={
                (isCurrentAnchor && targetRoot) || targetFolderId === folder.id ? 'true' : undefined
              }
              data-folder-grid-anchor={isCurrentAnchor ? 'true' : undefined}
              data-project-grid-drop-root={rootTarget ? 'true' : undefined}
              title={!isCurrentAnchor && folder.description ? folder.description : undefined}
            >
              <div className="project-table-select-cell" role="cell">
                {!isCurrentAnchor && (
                  <label
                    aria-label={`Select folder ${folder.name}`}
                    title={`Select folder ${folder.name}`}
                  >
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => onToggleFolderSelection(folder.id)}
                    />
                  </label>
                )}
              </div>
              <span className="project-table-folder-main" role="cell">
                <button
                  type="button"
                  className="project-table-open project-table-folder-open"
                  onClick={() =>
                    isCurrentAnchor ? void onNavigateUp() : void onOpenFolder(folder.id)
                  }
                  title={
                    isCurrentAnchor
                      ? `Back to ${parentFolder?.name ?? 'All Projects'}`
                      : (folder.description ?? `Open folder ${folder.name}`)
                  }
                >
                  <span className="project-table-folder-art">
                    <FolderArtwork
                      folderId={folder.id}
                      thumbnails={isCurrentAnchor ? [] : folder.preview_thumbnails}
                      FolderIcon={FolderGlyph}
                    />
                  </span>
                  <span className="project-table-folder-copy">
                    <span className="project-table-name">
                      {rootTarget
                        ? 'All Projects'
                        : isCurrentAnchor
                          ? `Back to ${parentFolder?.name ?? 'All Projects'}`
                          : folder.name}
                    </span>
                    {!isCurrentAnchor && (
                      <span className="project-table-muted project-table-folder-count">
                        {folder.project_count} {folder.project_count === 1 ? 'project' : 'projects'}
                      </span>
                    )}
                  </span>
                </button>
              </span>
              <span
                className="project-table-folder-description-cell project-table-muted"
                role="cell"
                aria-colspan={3}
                title={isCurrentAnchor ? undefined : (folder.description ?? undefined)}
              >
                {!isCurrentAnchor ? folder.description : null}
              </span>
              <span
                className="project-table-actions-cell"
                role="cell"
                onClick={(event) => event.stopPropagation()}
              >
                {isCurrentAnchor ? (
                  <button
                    type="button"
                    className="project-table-back-action"
                    onClick={() => void onNavigateUp()}
                    aria-label="Go up one folder"
                  >
                    <ArrowLeftIcon size={14} />
                  </button>
                ) : (
                  <Dropdown
                    align="right"
                    portal
                    trigger={(props) => (
                      <IconButton
                        variant="ghost"
                        icon={
                          <span className="project-grid-menu-dots" aria-hidden="true">
                            •••
                          </span>
                        }
                        title="Folder options"
                        aria-label={`Options for ${folder.name}`}
                        {...props}
                      />
                    )}
                  >
                    {currentFolderId && onMoveFolder && (
                      <DropdownItem
                        icon={<ArrowUpIcon size={14} />}
                        onSelect={() =>
                          void onMoveFolder(folder.id, parentFolder?.id ?? null).catch(() => {})
                        }
                      >
                        Move up one level
                      </DropdownItem>
                    )}
                    <DropdownItem
                      icon={<EditIcon size={14} />}
                      onSelect={() => onRenameFolder(folder)}
                    >
                      Edit folder
                    </DropdownItem>
                    <DropdownItem
                      variant="danger"
                      icon={<TrashIcon size={14} />}
                      onSelect={() => onDeleteFolder(folder)}
                    >
                      Delete
                    </DropdownItem>
                  </Dropdown>
                )}
              </span>
            </div>
          );
        }

        if (!project) return null;
        const isSelected = selectedProjectPaths.has(project.path);
        const hideMainBranchWarning = project.hide_main_branch_warning === true;
        const isRegeneratingThumbnail = regeneratingThumbnailProjectPath === project.path;

        return (
          <div
            key={project.path}
            {...sharedItemProps}
            className={`project-table-row project-grid-drag-item ${isSelected ? 'is-selected' : ''}`}
            data-project-grid-kind="project"
            data-tooltip-disabled
            data-project-grid-path={project.path}
            role="row"
          >
            <div className="project-table-select-cell" role="cell">
              <label aria-label={`Select ${project.name}`}>
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => onToggleProjectSelection(project.path)}
                />
              </label>
            </div>

            <div className="project-table-name-cell" role="cell">
              <button
                type="button"
                className="project-table-open"
                onClick={() => onSelectProject(project)}
              >
                <span className="project-table-thumbnail" aria-hidden="true">
                  {project.thumbnailData ? (
                    <img src={project.thumbnailData} alt="" draggable={false} />
                  ) : (
                    <span className="project-table-thumbnail-placeholder">
                      <CodeIcon size={16} />
                    </span>
                  )}
                </span>
                <span className="project-table-name-stack">
                  <span className="project-table-name-line">
                    <span className="project-table-name">{project.name}</span>
                    {isRegeneratingThumbnail && (
                      <span className="project-thumbnail-status">
                        <PixelLoader size="sm" label={`Regenerating ${project.name} thumbnail`} />
                        <span>Regenerating…</span>
                      </span>
                    )}
                    {project.workspace_subpath && (
                      <span className="project-table-workspace">{project.workspace_subpath}</span>
                    )}
                  </span>
                </span>
              </button>
            </div>

            <span className="project-table-branch project-table-branch-cell" role="cell">
              {project.git_branch ? (
                <>
                  <BranchIcon />
                  <span>{project.git_branch}</span>
                </>
              ) : (
                <span className="project-table-muted">No branch</span>
              )}
            </span>

            <span
              role="cell"
              className={
                project.uncommitted_count && project.uncommitted_count > 0
                  ? 'project-table-changes project-table-changes-cell has-changes'
                  : 'project-table-changes project-table-changes-cell'
              }
            >
              {formatChanges(project.uncommitted_count)}
            </span>

            <span
              role="cell"
              className="project-table-muted project-table-last-opened project-table-last-opened-cell"
            >
              {formatLastOpened(project.last_opened)}
            </span>

            <div className="project-table-actions-cell" role="cell">
              <ProjectCardMenu
                onOpenSettings={() => onOpenProjectSettings(project)}
                hideMainBranchWarning={hideMainBranchWarning}
                onToggleMainBranchWarning={(hidden) =>
                  onToggleMainBranchWarning(project.path, hidden)
                }
                onRename={project.is_external ? undefined : () => onRenameProject(project)}
                onMoveToFolder={() => onOpenMoveModal(project)}
                onMoveToWorkspace={() => onOpenMoveWorkspaceModal(project)}
                onExportAsTemplate={() => onExportAsTemplate(project.path)}
                onUploadThumbnail={() => onUploadThumbnail(project)}
                onRegenerateThumbnail={
                  onRegenerateThumbnail
                    ? () => onRegenerateThumbnail(project.path, project.name)
                    : undefined
                }
                isRegeneratingThumbnail={isRegeneratingThumbnail}
                isThumbnailCaptureInProgress={Boolean(regeneratingThumbnailProjectPath)}
                onDelete={() => onDeleteProject(project)}
                isExternal={project.is_external}
                onRemove={() => onRemoveProject(project)}
                isPinned={pinnedSet?.has(project.path) ?? false}
                onTogglePin={
                  onTogglePin ? (pinned) => onTogglePin(project.path, pinned) : undefined
                }
              />
            </div>
          </div>
        );
      })}
      {!isNavigatingFolder &&
        (items.length === 0 ||
          (currentFolder && items.length === 1 && items[0]?.kind === 'folder')) && (
          <div className="project-table-empty" role="status">
            {searchQuery
              ? 'No items found. Try a different search term.'
              : 'This folder is empty. Move projects here or create a new project.'}
          </div>
        )}
    </div>
  );
}
