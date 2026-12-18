/**
 * ProjectGridView — renders the grid of folders + project cards, or the
 * empty-state when nothing matches. Extracted from ProjectList.
 *
 * @module components/ProjectGridView
 */

import { FolderCard } from './FolderCard';
import { ProjectCard } from './ProjectCard';
import { ProjectTableView } from './ProjectTableView';
import { EmptyState } from '../primitives/EmptyState';
import { Button } from '../primitives/Button';
import { PlusIcon } from '@/components/icons';
import type { DashboardProject } from '../../lib/project';
import type { FolderInfo } from '../../lib/folders';
import { useProjectGridDrag } from '../../hooks/useProjectGridDrag';
import { folderGridItemKey } from '../../lib/project-grid-drag';
import {
  prependFolderAnchor,
  type ProjectGridItem,
  type ProjectGridProject,
} from './projectGridNavigation';
import { useDashboardFolderGridNavigation } from './useDashboardFolderGridNavigation';
import '../../styles/features/dashboard/project-grid-drag.css';

/** Dashboard project presentation modes. */
export type ProjectViewMode = 'grid' | 'list';

/** Props for rendering projects as cards or selectable rows. */
export interface ProjectGridViewProps {
  viewMode: ProjectViewMode;
  currentFolderId: string | null;
  currentFolder: FolderInfo | null;
  parentFolder: FolderInfo | null;
  folderContentsLoading: boolean;
  folderContentsError?: string | null;
  onRetryFolderContents?: () => void;
  searchQuery: string;
  totalCount: number;
  filteredFolders: FolderInfo[];
  filteredProjects: ProjectGridProject[];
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
  /** Persist a new mixed order of visible folders and projects. */
  onReorderProjects?: (orderedPaths: string[]) => void;
  /** Move a dragged project into a dashboard folder. */
  onDropProjectIntoFolder?: (projectPath: string, folderId: string) => Promise<void>;
  /** Move a dragged project out of its current folder to All Projects. */
  onDropProjectToRoot?: (projectPath: string) => Promise<void>;
  /** Move a folder into another folder, or back to the root. */
  onMoveFolder?: (folderId: string, parentId: string | null) => Promise<void>;
  /** Current mixed order, supplied only when manual sorting is active. */
  manualOrder?: string[];
  onRemoveProject: (project: DashboardProject) => void;

  onOpenFolder: (folderId: string) => void;
  onNavigateUp: () => void;
  onNavigateRoot: () => void;
  onRenameFolder: (folder: FolderInfo) => void;
  onDeleteFolder: (folder: FolderInfo) => void;

  /** Set of currently pinned project paths (for menu state). */
  pinnedSet?: ReadonlySet<string>;
  /** Toggle pin state for a project. */
  onTogglePin?: (projectPath: string, pinned: boolean) => void | Promise<void>;
  /** Start the create-project flow (drives the zero-projects empty-state CTA). */
  onCreateProject?: () => void;
}

/**
 * Renders the dashboard project/folder collection in grid or list mode.
 * @param props - Projects, folders, selection state, and dashboard action callbacks.
 */
export function ProjectGridView({
  viewMode,
  currentFolderId,
  currentFolder,
  parentFolder,
  folderContentsLoading,
  folderContentsError,
  onRetryFolderContents,
  searchQuery,
  totalCount,
  filteredFolders,
  filteredProjects,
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
  onReorderProjects,
  onDropProjectIntoFolder,
  onDropProjectToRoot,
  onMoveFolder,
  manualOrder,
  onRemoveProject,
  onOpenFolder,
  onNavigateUp,
  onNavigateRoot,
  onRenameFolder,
  onDeleteFolder,
  pinnedSet,
  onTogglePin,
  onCreateProject,
}: ProjectGridViewProps) {
  const {
    orderedPaths,
    activePath,
    activeMode,
    targetFolderId,
    targetRoot,
    canReorder,
    announcement,
    gridRef,
    onGridPointerDown,
    onGridClickCapture,
    onGridKeyDown,
    onGridDragStart,
    onGridLostPointerCapture,
  } = useProjectGridDrag({
    projectPaths: filteredProjects.map((project) => project.path),
    folders: filteredFolders.map(({ id, name }) => ({ id, name })),
    manualOrder,
    canReorder: Boolean(onReorderProjects) && !searchQuery,
    canDropIntoFolder: Boolean(onDropProjectIntoFolder),
    onReorderProjects,
    onDropProjectIntoFolder,
    onDropProjectToRoot,
    onMoveFolder,
  });

  const folderByKey = new Map(
    filteredFolders.map((folder) => [folderGridItemKey(folder.id), folder] as const)
  );
  const projectByPath = new Map(
    filteredProjects.map((project) => [project.path, project] as const)
  );
  const orderedGridItems = orderedPaths.flatMap<ProjectGridItem>((key) => {
    const folder = folderByKey.get(key);
    if (folder) return [{ key, kind: 'folder' as const, folder }];
    const project = projectByPath.get(key);
    return project ? [{ key, kind: 'project' as const, project }] : [];
  });

  const gridItems = currentFolder
    ? prependFolderAnchor(orderedGridItems, currentFolder)
    : orderedGridItems;
  const {
    displayItems,
    isAway,
    isBusy: isNavigatingFolder,
    phase: folderNavigationPhase,
    openFolder: handleGridOpenFolder,
    navigateUp: handleGridNavigateUp,
    navigateRoot: handleGridNavigateRoot,
  } = useDashboardFolderGridNavigation({
    viewMode,
    currentFolderId,
    folderContentsLoading,
    items: gridItems,
    gridRef,
    onOpenFolder,
    onNavigateUp,
    onNavigateRoot,
  });

  if (folderContentsError && currentFolder) {
    return (
      <div className="project-list-empty" role="alert">
        <p>Couldn’t refresh this folder: {folderContentsError}</p>
        <Button variant="secondary" onClick={onRetryFolderContents}>
          Try again
        </Button>
        <Button variant="secondary" onClick={onNavigateUp}>
          Back
        </Button>
        <Button variant="secondary" onClick={onNavigateRoot}>
          All Projects
        </Button>
      </div>
    );
  }

  if (
    totalCount === 0 &&
    filteredFolders.length === 0 &&
    filteredProjects.length === 0 &&
    !folderContentsLoading &&
    !currentFolder
  ) {
    return (
      <div className="project-list-empty">
        {searchQuery ? (
          <EmptyState title="No items found" description="Try a different search term" />
        ) : currentFolderId ? (
          <EmptyState
            title="This folder is empty"
            description="Move projects here or create a new project"
          />
        ) : (
          <EmptyState
            title="No projects yet"
            description="You don't need a repo or any code to start — pick a template and your AI agent builds it."
            action={
              onCreateProject ? (
                <Button
                  variant="primary"
                  onClick={onCreateProject}
                  leftIcon={<PlusIcon size={16} />}
                >
                  Create your first project
                </Button>
              ) : undefined
            }
          />
        )}
      </div>
    );
  }

  if (viewMode === 'list') {
    return (
      <>
        <div
          className="project-grid-drag-status"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {announcement}
        </div>
        <ProjectTableView
          items={displayItems}
          searchQuery={searchQuery}
          currentFolderId={currentFolderId}
          currentFolder={currentFolder}
          parentFolder={parentFolder}
          gridRef={gridRef}
          onGridPointerDown={onGridPointerDown}
          onGridClickCapture={onGridClickCapture}
          onGridKeyDown={onGridKeyDown}
          onGridDragStart={onGridDragStart}
          onGridLostPointerCapture={onGridLostPointerCapture}
          activePath={activePath}
          activeMode={activeMode}
          targetFolderId={targetFolderId}
          targetRoot={targetRoot}
          canReorder={canReorder}
          canDrag={Boolean(onDropProjectIntoFolder)}
          isNavigatingFolder={isNavigatingFolder}
          isAway={isAway}
          folderNavigationPhase={folderNavigationPhase}
          onOpenFolder={handleGridOpenFolder}
          onNavigateUp={handleGridNavigateUp}
          onRenameFolder={onRenameFolder}
          onDeleteFolder={onDeleteFolder}
          onMoveFolder={onMoveFolder}
          selectedProjectPaths={selectedProjectPaths}
          selectedFolderIds={selectedFolderIds}
          allVisibleSelected={allVisibleSelected}
          someVisibleSelected={someVisibleSelected}
          onSelectAllVisible={onSelectAllVisible}
          onToggleProjectSelection={onToggleProjectSelection}
          onToggleFolderSelection={onToggleFolderSelection}
          onSelectProject={onSelectProject}
          onOpenProjectSettings={onOpenProjectSettings}
          onDeleteProject={onDeleteProject}
          onRenameProject={onRenameProject}
          onToggleMainBranchWarning={onToggleMainBranchWarning}
          onOpenMoveModal={onOpenMoveModal}
          onOpenMoveWorkspaceModal={onOpenMoveWorkspaceModal}
          onExportAsTemplate={onExportAsTemplate}
          onUploadThumbnail={onUploadThumbnail}
          onRegenerateThumbnail={onRegenerateThumbnail}
          regeneratingThumbnailProjectPath={regeneratingThumbnailProjectPath}
          onRemoveProject={onRemoveProject}
          pinnedSet={pinnedSet}
          onTogglePin={onTogglePin}
        />
      </>
    );
  }

  return (
    <>
      <div className="project-grid-drag-status" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
      <div
        className="project-grid"
        ref={gridRef}
        data-folder-grid-phase={folderNavigationPhase ?? undefined}
        aria-busy={isNavigatingFolder || undefined}
        onPointerDown={onGridPointerDown}
        onClickCapture={onGridClickCapture}
        onKeyDown={onGridKeyDown}
        onDragStart={onGridDragStart}
        onLostPointerCapture={onGridLostPointerCapture}
      >
        {displayItems.map((item) => {
          const isFolder = item.kind === 'folder';
          const name = isFolder ? item.folder.name : item.project.name;
          const isCurrentAnchor = isFolder && item.folder.id === currentFolderId;
          const isAwayItem = isAway(item);
          const isTransitionHidden = isAwayItem || (isNavigatingFolder && !isCurrentAnchor);
          const canDragItem =
            !isCurrentAnchor &&
            !isNavigatingFolder &&
            (canReorder || (isFolder ? Boolean(onMoveFolder) : Boolean(onDropProjectIntoFolder)));
          const sharedItemProps = {
            'data-project-grid-item': isCurrentAnchor ? undefined : 'true',
            'data-project-grid-key': item.key,
            'data-project-grid-name': name,
            'data-folder-grid-away': isAwayItem ? 'true' : undefined,
            'data-project-grid-draggable': canDragItem ? 'true' : undefined,
            'aria-hidden': isTransitionHidden ? true : undefined,
            inert: isTransitionHidden ? true : undefined,
            role: canReorder && !isCurrentAnchor ? ('group' as const) : undefined,
            tabIndex: canReorder && !isCurrentAnchor ? 0 : undefined,
            'aria-label':
              canReorder && !isCurrentAnchor
                ? `Move ${name}. Press Space or Enter to pick up, use arrow keys to move, then press Space or Enter to drop.`
                : undefined,
            'aria-roledescription':
              canReorder && !isCurrentAnchor ? `sortable ${item.kind}` : undefined,
            'data-project-grid-drag-mode':
              activePath === item.key ? (activeMode ?? undefined) : undefined,
            'data-project-grid-dragging':
              activePath === item.key && activeMode === 'pointer' ? 'true' : undefined,
          };

          if (isFolder) {
            const folder = item.folder;
            const openFolder = () => {
              if (isCurrentAnchor) void handleGridNavigateUp();
              else if (isNavigatingFolder) return;
              else void handleGridOpenFolder(folder.id);
            };
            return (
              <div
                {...sharedItemProps}
                key={item.key}
                className="project-grid-drag-folder"
                data-project-grid-kind="folder"
                data-project-grid-folder={isCurrentAnchor ? undefined : 'true'}
                data-project-grid-folder-id={folder.id}
                data-project-grid-folder-name={folder.name}
                data-project-grid-drop-target={
                  (isCurrentAnchor && targetRoot) || targetFolderId === folder.id
                    ? 'true'
                    : undefined
                }
                data-folder-grid-anchor={isCurrentAnchor ? 'true' : undefined}
                data-project-grid-drop-root={
                  isCurrentAnchor && activePath !== null && projectByPath.has(activePath)
                    ? 'true'
                    : undefined
                }
              >
                <FolderCard
                  folder={folder}
                  onOpen={openFolder}
                  onBack={isCurrentAnchor ? () => void handleGridNavigateUp() : undefined}
                  onNavigateRoot={
                    isCurrentAnchor && parentFolder
                      ? () => void handleGridNavigateRoot()
                      : undefined
                  }
                  backLabel={parentFolder?.name ?? 'All Projects'}
                  backDisabled={isNavigatingFolder && folderNavigationPhase !== 'waiting'}
                  onRename={() => onRenameFolder(folder)}
                  onDelete={() => onDeleteFolder(folder)}
                  onMoveUp={
                    !isCurrentAnchor && currentFolderId && onMoveFolder
                      ? () => void onMoveFolder(folder.id, parentFolder?.id ?? null).catch(() => {})
                      : undefined
                  }
                />
                {isCurrentAnchor && activePath !== null && projectByPath.has(activePath) && (
                  <span className="project-grid-root-drop-label" aria-hidden="true">
                    All Projects
                  </span>
                )}
              </div>
            );
          }

          const project = item.project;
          return (
            <div
              {...sharedItemProps}
              key={item.key}
              className="project-grid-drag-item"
              data-project-grid-kind="project"
              data-project-grid-path={project.path}
            >
              <ProjectCard
                project={project}
                thumbnailData={project.thumbnailData}
                onSelect={() => onSelectProject(project)}
                onOpenSettings={() => onOpenProjectSettings(project)}
                onDelete={() => onDeleteProject(project)}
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
                isRegeneratingThumbnail={regeneratingThumbnailProjectPath === project.path}
                isThumbnailCaptureInProgress={Boolean(regeneratingThumbnailProjectPath)}
                isExternal={project.is_external}
                onRemove={() => onRemoveProject(project)}
                isPinned={pinnedSet?.has(project.path) ?? false}
                onTogglePin={
                  onTogglePin ? (pinned) => onTogglePin(project.path, pinned) : undefined
                }
              />
            </div>
          );
        })}
        {currentFolder &&
          !folderContentsLoading &&
          filteredFolders.length === 0 &&
          filteredProjects.length === 0 && (
            <div className="project-grid-empty" role="status">
              <EmptyState
                title="This folder is empty"
                description="Move projects here or create a new project"
              />
            </div>
          )}
      </div>
    </>
  );
}
