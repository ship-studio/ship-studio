/**
 * ProjectList component that displays the main dashboard with all projects.
 *
 * This is the home screen of the application, showing:
 * - Grid of folders and project cards with thumbnails and metadata
 * - Search filtering with Cmd+K keyboard shortcut
 * - Sorting options (last opened, name, last deployed)
 * - Folder navigation with breadcrumb
 * - Integration status bar (GitHub, Vercel, Claude)
 * - Project and folder creation/deletion
 *
 * @module components/ProjectList
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  DashboardProject,
  setHideMainBranchWarning,
  uploadProjectThumbnail,
  renameProject,
  exportProjectAsTemplate,
  getDevServerPort,
  setDevServerPort,
} from '../../lib/project';
import { preferredPortForProject } from '../../lib/ports';
import {
  asCommandError,
  formatCommandError,
  isExpectedCommandError,
  isExpectedRenameRefusal,
  isProjectFolderGoneError,
} from '../../lib/errors';
import { logger } from '../../lib/logger';
import { trackEvent, trackError } from '../../lib/analytics';
import { getFiledProjectPaths, getFolderProjects, moveProjectToFolder } from '../../lib/folders';
import type { FolderDetails, FolderInfo } from '../../lib/folders';
import { DashboardHeader } from './DashboardHeader';
import { DashboardSearch } from './DashboardSearch';
import { AgentsPanel } from './AgentsPanel';
import { MachineToolsPanel } from './MachineToolsPanel';
import { DashboardFolderModals } from './DashboardFolderModals';
import { ProjectGridView } from './ProjectGridView';
import { RenameProjectModal } from './RenameProjectModal';
import { SearchAndSort } from './SearchAndSort';
import { FolderBreadcrumb } from './FolderBreadcrumb';
import { MoveFolderModal } from './MoveFolderModal';
import { MoveWorkspaceModal } from './MoveWorkspaceModal';
import { SettingsModal } from './SettingsModal';
import { ProjectActionConfirmModal } from './ProjectActionConfirmModal';
import { ProjectListStatus } from './ProjectListStatus';
import { useProjectListData } from './useProjectListData';
import { ProjectBulkActionConfirm } from './ProjectBulkActionConfirm';
import { BulkFolderEditModal } from './BulkFolderEditModal';
import { DashboardPreferencesCard } from './DashboardPreferencesCard';
import { DashboardCommunityBanner } from './DashboardCommunityBanner';
import { GitHubCalendar, type GitHubCalendarSummary } from './GitHubCalendar';
import { useModal } from '../../contexts/ModalContext';
import { useDashboardVisibility } from '../../hooks/useDashboardVisibility';
import { moveProjectToAccount, getProjectAccountId } from '../../lib/accounts';
import { showThumbnailCaptureFeedback } from '../../lib/projectThumbnailFeedback';
import { useActiveAccount } from '../../hooks/useActiveAccount';
import { useProjectViewModeCommands } from '../../hooks/useProjectViewModeCommands';
import { useProjectRemovalActions } from '../../hooks/useProjectRemovalActions';
import { useOptionalToast } from '../../contexts/ToastContext';
import { ProjectSettingsModal } from '../workspace/ProjectSettingsModal';
import { DashboardWorkspaceChip } from './DashboardWorkspaceChip';
import { ProjectThumbnailInput } from './ProjectThumbnailInput';
import { useProjectOrder } from './useProjectOrder';
import { useDashboardFolderItems } from './useDashboardFolderItems';
import { useDashboardFolderNavigation } from './useDashboardFolderNavigation';
import { useDashboardFolderCommands } from './useDashboardFolderCommands';
import { useMoveDashboardFolder } from './useMoveDashboardFolder';
import { useDashboardBulkActions } from './useDashboardBulkActions';
import { useDeleteDashboardFolder } from './useDeleteDashboardFolder';
import { useDashboardFolderDetails } from './useDashboardFolderDetails';
import type { ProjectViewMode } from './ProjectGridView';

/** Basic project info for selection callback */
interface Project {
  name: string;
  path: string;
  thumbnail: string | null;
}
const PROJECT_VIEW_MODE_STORAGE_KEY = 'ship-studio-project-view-mode';
function getInitialProjectViewMode(): ProjectViewMode {
  return localStorage.getItem(PROJECT_VIEW_MODE_STORAGE_KEY) === 'list' ? 'list' : 'grid';
}

/** Props for the ProjectList component */
interface ProjectListProps {
  /** Callback when a project is selected to open */
  onSelectProject: (project: Project) => void;
  /** Callback to open the create project wizard */
  onCreateProject: () => void;
  /** Callback to open the import project wizard */
  onImportProject?: () => void;
  /** Whether GitHub is authenticated (import requires GitHub) */
  isGitHubAuthenticated?: boolean;
  /** Callback when user tries to import without GitHub auth */
  onGitHubConnectForImport?: () => void;
  /** GitHub username for contribution calendar */
  githubUsername?: string | null;
  /** Whether the initial auth check has completed */
  isAuthCheckDone?: boolean;
  /** Callback when loading state changes */
  onLoadingChange?: (loading: boolean) => void;
  /** Background cleanup status message (shown below loading spinner) */
  cleanupStatus?: string | null;
  /** Set of currently pinned project paths. */
  pinnedSet?: ReadonlySet<string>;
  /** Toggle pin state for a project. */
  onTogglePin?: (projectPath: string, pinned: boolean) => void | Promise<void>;
  /** Open the workspace switcher (shown as a chip beside "All Projects"). */
  onSwitchAccount?: () => void;
  /** Capture a thumbnail for this project. */
  onRegenerateThumbnail?: (
    projectPath: string,
    projectName: string
  ) => Promise<{ thumbnailData: string | null; changed: boolean } | null>;
  /** Path with a manual thumbnail capture in progress. */
  regeneratingThumbnailProjectPath?: string | null;
}
export function ProjectList({
  onSelectProject,
  onCreateProject,
  onImportProject,
  isGitHubAuthenticated = true,
  onGitHubConnectForImport,
  githubUsername,
  isAuthCheckDone = false,
  onLoadingChange,
  cleanupStatus,
  pinnedSet,
  onTogglePin,
  onSwitchAccount,
  onRegenerateThumbnail,
  regeneratingThumbnailProjectPath,
}: ProjectListProps) {
  /** Hidden <input type="file"> reused across cards. The current upload
   *  target lives in a ref (not state) so the change handler reads the
   *  freshest path even if the user clicks fast through several cards. */
  const thumbnailInputRef = useRef<HTMLInputElement>(null);
  const thumbnailTargetPathRef = useRef<string | null>(null);
  const { showToast } = useOptionalToast();
  // Drives a reload whenever the active workspace changes (see the load effect).
  const { activeAccount, accounts } = useActiveAccount();
  const activeAccountId = activeAccount?.id;
  const {
    projects,
    setProjects,
    folders,
    filedPaths,
    loading,
    loadError,
    loadProjects,
    loadFolders,
    loadAll,
  } = useProjectListData(activeAccountId);
  const hasMultipleWorkspaces = accounts.length > 1;
  const [renameTarget, setRenameTarget] = useState<DashboardProject | null>(null);
  const [projectSettingsTarget, setProjectSettingsTarget] = useState<DashboardProject | null>(null);
  const [projectSettingsPort, setProjectSettingsPort] = useState<number | null>(null);
  const projectSettingsModal = useModal('projectSettings');
  const [githubActivitySummary, setGitHubActivitySummary] = useState<GitHubCalendarSummary | null>(
    null
  );
  const {
    currentFolderId,
    setCurrentFolderId,
    openFolder,
    currentFolder,
    folderPath,
    parentFolderId,
    parentFolder,
    childFolders,
    folderProjectPaths,
    folderContentsLoading,
    navigateUp,
    refreshCurrentFolderMembership,
  } = useDashboardFolderNavigation(folders);
  useEffect(() => {
    setCurrentFolderId(null);
  }, [activeAccountId, setCurrentFolderId]);
  const [showNewFolderModal, setShowNewFolderModal] = useState(false);
  const [renamingFolder, setRenamingFolder] = useState<FolderInfo | null>(null);
  const [moveProject, setMoveProject] = useState<DashboardProject | null>(null);
  const [moveProjectFolderId, setMoveProjectFolderId] = useState<string | null>(null);

  // Move to workspace modal state
  const [moveWorkspaceProject, setMoveWorkspaceProject] = useState<DashboardProject | null>(null);
  const [moveWorkspaceCurrentId, setMoveWorkspaceCurrentId] = useState<string | null>(null);

  // Settings / Changelog modal state
  const [showSettings, setShowSettings] = useState(false);
  const changelogModal = useModal('changelog');
  const bugReportModal = useModal('bugReport');
  const featureRequestModal = useModal('featureRequest');
  const {
    dashboardHeaderHidden,
    calendarHidden,
    slackCtaHidden,
    hideDashboardHeader,
    hideCalendar,
    hideSlackCta,
    setDashboardHeaderHidden,
    setCalendarHidden,
    setSlackCtaHidden,
  } = useDashboardVisibility();

  // Search is currently supplied by Cmd+K; the views still accept a query.
  const searchQuery: string = '';
  const orderWorkspaceId = activeAccountId ?? 'default';
  const { sortBy, manualOrder, setSortBy, reorderProjects } = useProjectOrder(
    orderWorkspaceId,
    currentFolderId
  );
  const { filteredProjects, filteredFolders, totalCount } = useDashboardFolderItems({
    projects,
    folders,
    childFolders,
    filedPaths,
    folderProjectPaths,
    currentFolderId,
    searchQuery,
    sortBy,
    manualOrder,
  });
  const [projectViewMode, setProjectViewMode] =
    useState<ProjectViewMode>(getInitialProjectViewMode);
  const handleRegenerateThumbnail = useCallback(
    async (projectPath: string, projectName: string) => {
      if (!onRegenerateThumbnail || regeneratingThumbnailProjectPath) return;
      try {
        const result = await onRegenerateThumbnail(projectPath, projectName);
        if (!result) {
          showThumbnailCaptureFeedback(result, showToast);
          return;
        }
        if (result.thumbnailData) {
          setProjects((previous) =>
            previous.map((project) =>
              project.path === projectPath
                ? { ...project, thumbnailData: result.thumbnailData }
                : project
            )
          );
        }
        showThumbnailCaptureFeedback(result, showToast);
        if (result.changed) await loadFolders();
      } catch (error) {
        const message = formatCommandError(asCommandError(error));
        logger.error('Failed to regenerate project thumbnail', { projectPath, error: message });
        showToast(`Couldn’t regenerate thumbnail: ${message}`, 'error');
      }
    },
    [loadFolders, onRegenerateThumbnail, regeneratingThumbnailProjectPath, setProjects, showToast]
  );

  // Notify parent when loading state changes
  useEffect(() => {
    onLoadingChange?.(loading);
  }, [loading, onLoadingChange]);
  const handleReorderProjects = reorderProjects;
  const {
    selectedProjectPaths,
    selectedFolderIds,
    selectedCount,
    selectedProjectCount,
    selectedFolderCount,
    selectedIncludesExternalProject,
    allVisibleSelected,
    someVisibleSelected,
    bulkConfirm,
    bulkActionLoading,
    setBulkConfirm,
    handleToggleProjectSelection,
    handleToggleFolderSelection,
    handleSelectAllVisible,
    handleClearSelection,
    removeProjectFromSelection,
    handleBeginBulkProjectAction,
    handleBulkProjectAction,
    folderEditTargets,
    closeFolderEdit,
    beginFolderEdit,
    saveFolderEdit,
  } = useDashboardBulkActions({
    filteredProjects,
    filteredFolders,
    pinnedSet,
    onTogglePin,
    loadAll,
    loadFolders,
    showToast,
    viewMode: projectViewMode,
  });
  const handleProjectViewModeChange = useCallback(
    (mode: ProjectViewMode) => {
      setProjectViewMode(mode);
      localStorage.setItem(PROJECT_VIEW_MODE_STORAGE_KEY, mode);
      if (mode === 'grid') {
        handleClearSelection();
      }
    },
    [handleClearSelection]
  );
  useProjectViewModeCommands(handleProjectViewModeChange);
  const {
    deleteConfirm,
    setDeleteConfirm,
    removeConfirm,
    setRemoveConfirm,
    deleting,
    removing,
    handleDelete,
    handleRemoveFromApp,
  } = useProjectRemovalActions({
    pinnedSet,
    onTogglePin,
    loadAll,
    showToast,
    removeProjectFromSelection,
  });

  // Performs the rename and refreshes the dashboard. Throws on failure so the
  // modal can render the backend's reason inline (e.g. "Close this project
  // before renaming it.").
  const handleRename = async (newName: string) => {
    if (!renameTarget) return;
    try {
      await renameProject(renameTarget.path, newName);
      void trackEvent('project_renamed', { $screen_name: 'Dashboard' });
      await loadAll();
    } catch (error) {
      const message = formatCommandError(asCommandError(error));
      // Anticipated refusals (name taken, project open elsewhere, invalid
      // name, external project) are rendered inline by the modal — they're
      // user states, not malfunctions.
      if (isExpectedRenameRefusal(error)) {
        logger.warn('Rename refused', { error: message });
      } else {
        trackError('project_rename', error, 'Dashboard');
        logger.error('Failed to rename project', { error: message });
      }
      throw error;
    }
  };

  const handleToggleMainBranchWarning = async (projectPath: string, hidden: boolean) => {
    try {
      await setHideMainBranchWarning(projectPath, hidden);
      // Update local state immediately for responsive UI
      setProjects((prev) =>
        prev.map((p) => (p.path === projectPath ? { ...p, hide_main_branch_warning: hidden } : p))
      );
    } catch (error) {
      logger.error('Failed to toggle main branch warning', {
        error: formatCommandError(asCommandError(error)),
      });
      alert('Failed to update main branch warning: ' + formatCommandError(asCommandError(error)));
    }
  };

  const handleUploadThumbnail = (project: DashboardProject) => {
    thumbnailTargetPathRef.current = project.path;
    // Reset value so selecting the same file twice still triggers `change`.
    if (thumbnailInputRef.current) {
      thumbnailInputRef.current.value = '';
      thumbnailInputRef.current.click();
    }
  };

  const handleThumbnailFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const projectPath = thumbnailTargetPathRef.current;
    thumbnailTargetPathRef.current = null;
    if (!file || !projectPath) return;
    try {
      const buf = await file.arrayBuffer();
      const bytes = Array.from(new Uint8Array(buf));
      const dataUrl = await uploadProjectThumbnail(projectPath, bytes);
      setProjects((prev) =>
        prev.map((p) =>
          p.path === projectPath
            ? { ...p, thumbnail: '.shipstudio/thumbnail.png', thumbnailData: dataUrl }
            : p
        )
      );
      void trackEvent('project_thumbnail_uploaded', { $screen_name: 'Dashboard' });
    } catch (error) {
      // CommandError rejections are plain objects — String() renders
      // "[object Object]" (issue #823); format to the real message.
      logger.error('Failed to upload thumbnail', {
        error: formatCommandError(asCommandError(error)),
      });
      alert('Failed to upload thumbnail: ' + formatCommandError(asCommandError(error)));
    }
  };

  const handleExportAsTemplate = async (projectPath: string) => {
    try {
      const result = await exportProjectAsTemplate(projectPath);
      if (result) {
        void trackEvent('project_exported_as_template', { $screen_name: 'Dashboard' });
        alert(`Template exported to:\n${result}`);
      }
      // If result is null, user cancelled the dialog - no action needed
    } catch (error) {
      logger.error('Failed to export template', {
        error: formatCommandError(asCommandError(error)),
      });
      alert('Failed to export template: ' + formatCommandError(asCommandError(error)));
    }
  };

  const { handleCreateFolder, handleRenameFolder } = useDashboardFolderDetails(
    currentFolderId,
    loadFolders
  );

  const handleSaveFolder = async (name: string, details: FolderDetails) => {
    if (!renamingFolder) return;
    await handleRenameFolder(renamingFolder, name, details);
  };

  const { deleteFolderConfirm, setDeleteFolderConfirm, deletingFolder, handleDeleteFolder } =
    useDeleteDashboardFolder(currentFolderId, setCurrentFolderId, loadAll);

  const handleMoveProject = async (folderId: string | null) => {
    if (!moveProject) return;
    await moveProjectToFolder(moveProject.path, folderId);
    void trackEvent('project_moved_to_folder', { $screen_name: 'Dashboard' });
    setMoveProject(null);
    setMoveProjectFolderId(null);
    // Refresh data without showing the full loading spinner
    await Promise.all([loadProjects(), loadFolders()]);
    refreshCurrentFolderMembership();
  };

  const handleDropProjectIntoFolder = useCallback(
    async (projectPath: string, folderId: string) => {
      try {
        await moveProjectToFolder(projectPath, folderId);
        void trackEvent('project_moved_to_folder', { $screen_name: 'Dashboard' });
        await Promise.all([loadProjects(), loadFolders()]);
        refreshCurrentFolderMembership();
      } catch (error) {
        const message = formatCommandError(asCommandError(error));
        logger.error('Failed to move project to folder', { projectPath, folderId, error: message });
        showToast(`Couldn’t move project to folder: ${message}`, 'error');
        throw error;
      }
    },
    [loadFolders, loadProjects, refreshCurrentFolderMembership, showToast]
  );

  const handleDropProjectToRoot = useCallback(
    async (projectPath: string) => {
      try {
        await moveProjectToFolder(projectPath, null);
        void trackEvent('project_moved_to_folder', { $screen_name: 'Dashboard' });
        await Promise.all([loadProjects(), loadFolders()]);
        refreshCurrentFolderMembership();
      } catch (error) {
        const message = formatCommandError(asCommandError(error));
        logger.error('Failed to move project to All Projects', { projectPath, error: message });
        showToast(`Couldn’t move project to All Projects: ${message}`, 'error');
        throw error;
      }
    },
    [loadFolders, loadProjects, refreshCurrentFolderMembership, showToast]
  );

  const handleMoveFolder = useMoveDashboardFolder({
    loadFolders,
    refreshCurrentFolderMembership,
  });
  const handleOpenNewFolderModal = useCallback(() => setShowNewFolderModal(true), []);

  useDashboardFolderCommands({
    currentFolderId,
    parentFolderId,
    childFolders,
    onNavigateUp: navigateUp,
    onCreateFolder: handleOpenNewFolderModal,
    onEditFolder: setRenamingFolder,
    onMoveFolder: handleMoveFolder,
  });

  const handleMoveProjectToWorkspace = async (accountId: string) => {
    if (!moveWorkspaceProject) return;
    const projectName = moveWorkspaceProject.name;
    const workspaceName = accounts.find((a) => a.id === accountId)?.name ?? 'workspace';
    try {
      await moveProjectToAccount(moveWorkspaceProject.path, accountId);
      void trackEvent('project_moved_to_workspace', { $screen_name: 'Dashboard' });
      showToast(`Moved "${projectName}" to ${workspaceName}`, 'success');
    } catch (err) {
      showToast(formatCommandError(asCommandError(err)), 'error');
    } finally {
      setMoveWorkspaceProject(null);
      setMoveWorkspaceCurrentId(null);
      await loadProjects();
    }
  };

  const handleOpenMoveWorkspaceModal = async (project: DashboardProject) => {
    const currentId = await getProjectAccountId(project.path);
    setMoveWorkspaceCurrentId(currentId);
    setMoveWorkspaceProject(project);
  };

  const handleOpenMoveModal = async (project: DashboardProject) => {
    try {
      // Check if project is currently in a folder
      const paths = await getFiledProjectPaths();
      const isInFolder = paths.includes(project.path);
      let containingFolderId: string | null = null;

      if (isInFolder) {
        // Find the folder that directly contains this project.
        for (const folder of folders) {
          const folderPaths = await getFolderProjects(folder.id);
          if (folderPaths.includes(project.path)) {
            containingFolderId = folder.id;
            break;
          }
        }
      }

      setMoveProjectFolderId(containingFolderId);
      setMoveProject(project);
    } catch (error) {
      const message = formatCommandError(asCommandError(error));
      logger.error('Failed to load project folder', { projectPath: project.path, error: message });
      showToast(`Couldn’t open folder options: ${message}`, 'error');
    }
  };

  const handleDashboardDrag = useCallback((e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, a, input, select, [role="button"]')) return;
    e.preventDefault();
    void getCurrentWindow().startDragging();
  }, []);

  const handleDashboardDoubleClick = useCallback((e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, a, input, select, [role="button"]')) return;
    const win = getCurrentWindow();
    void win.isMaximized().then((maximized) => {
      void (maximized ? win.unmaximize() : win.maximize());
    });
  }, []);

  const handleOpenProjectSettings = useCallback(
    async (project: DashboardProject) => {
      try {
        const savedPort = await getDevServerPort(project.path);
        setProjectSettingsTarget(project);
        setProjectSettingsPort(savedPort ?? preferredPortForProject(project.path));
        projectSettingsModal.open();
      } catch (error) {
        // A folder moved/deleted outside Ship Studio is Expected — still shown,
        // not filed as a bug (issue #951).
        showToast(
          `Couldn't load settings for ${project.name}: ${formatCommandError(asCommandError(error))}`,
          'error',
          undefined,
          { expected: isProjectFolderGoneError(error) || isExpectedCommandError(error) }
        );
      }
    },
    [projectSettingsModal, showToast]
  );

  const handleSaveProjectSettings = useCallback(
    async (port: number) => {
      if (!projectSettingsTarget) return;
      try {
        await setDevServerPort(projectSettingsTarget.path, port);
        setProjectSettingsPort(port);
        showToast('Project settings saved', 'success');
      } catch (error) {
        showToast(
          `Couldn't save settings for ${projectSettingsTarget.name}: ${formatCommandError(asCommandError(error))}`,
          'error'
        );
      }
    },
    [projectSettingsTarget, showToast]
  );

  useEffect(() => {
    if (!projectSettingsModal.isOpen) {
      setProjectSettingsTarget(null);
      setProjectSettingsPort(null);
    }
  }, [projectSettingsModal.isOpen]);

  return (
    <div className="dashboard-scroll-container">
      <div
        className="dashboard-drag-region"
        onMouseDown={handleDashboardDrag}
        onDoubleClick={handleDashboardDoubleClick}
      />
      <div className="project-list dashboard">
        {!dashboardHeaderHidden && (
          <DashboardHeader
            onHide={hideDashboardHeader}
            aboveTitle={
              githubActivitySummary && (
                <div
                  className="github-calendar-total github-calendar-total--centered"
                  data-view={githubActivitySummary.view}
                  aria-live="polite"
                >
                  <span>{githubActivitySummary.lead}</span>
                  <strong className="tabular-nums">{githubActivitySummary.count}</strong>
                  <span>{githubActivitySummary.description}</span>
                </div>
              )
            }
          />
        )}

        {!slackCtaHidden && <DashboardCommunityBanner onHide={hideSlackCta} />}

        {!calendarHidden && (
          <GitHubCalendar
            username={githubUsername}
            isAuthenticated={isGitHubAuthenticated}
            isAuthCheckDone={isAuthCheckDone}
            onHide={hideCalendar}
            onSummaryChange={setGitHubActivitySummary}
            showSummaryInCalendar={dashboardHeaderHidden}
          />
        )}

        <DashboardSearch />

        <section className="dashboard-projects-panel">
          <SearchAndSort
            title={currentFolderId ? 'Projects' : 'All Projects'}
            totalCount={totalCount}
            sortBy={sortBy}
            viewMode={projectViewMode}
            onSortChange={setSortBy}
            onViewModeChange={handleProjectViewModeChange}
            onNewFolder={() => setShowNewFolderModal(true)}
            onCreateProject={onCreateProject}
            onImportProject={onImportProject}
            isGitHubAuthenticated={isGitHubAuthenticated}
            onGitHubConnectForImport={onGitHubConnectForImport}
            selectionActions={{
              selectedCount,
              selectedProjectCount,
              selectedFolderCount,
              selectedIncludesExternalProject,
              onClear: handleClearSelection,
              onEditFolders: beginFolderEdit,
              onRemoveProjects: () => handleBeginBulkProjectAction('remove'),
              onDeleteProjects: () => handleBeginBulkProjectAction('delete'),
            }}
            titleAccessory={
              <>
                {hasMultipleWorkspaces && activeAccount && onSwitchAccount && (
                  <DashboardWorkspaceChip account={activeAccount} onSwitch={onSwitchAccount} />
                )}
                {currentFolderId && projectViewMode === 'list' && (
                  <FolderBreadcrumb folderPath={folderPath} onNavigate={setCurrentFolderId} />
                )}
              </>
            }
          />

          {loading || loadError ? (
            <ProjectListStatus
              cleanupStatus={cleanupStatus}
              loadError={loadError}
              loading={loading}
              onRetry={() => void loadAll()}
            />
          ) : (
            <>
              <ProjectGridView
                viewMode={projectViewMode}
                currentFolderId={currentFolderId}
                currentFolder={currentFolder}
                parentFolder={parentFolder}
                folderContentsLoading={folderContentsLoading}
                searchQuery={searchQuery}
                totalCount={totalCount}
                filteredFolders={filteredFolders}
                filteredProjects={filteredProjects}
                selectedProjectPaths={selectedProjectPaths}
                selectedFolderIds={selectedFolderIds}
                allVisibleSelected={allVisibleSelected}
                someVisibleSelected={someVisibleSelected}
                onSelectAllVisible={handleSelectAllVisible}
                onToggleProjectSelection={handleToggleProjectSelection}
                onToggleFolderSelection={handleToggleFolderSelection}
                onSelectProject={onSelectProject}
                onOpenProjectSettings={(project) => void handleOpenProjectSettings(project)}
                onDeleteProject={setDeleteConfirm}
                onRenameProject={setRenameTarget}
                onToggleMainBranchWarning={(path, hidden) =>
                  void handleToggleMainBranchWarning(path, hidden)
                }
                onOpenMoveModal={(project) => void handleOpenMoveModal(project)}
                onOpenMoveWorkspaceModal={(project) => void handleOpenMoveWorkspaceModal(project)}
                onExportAsTemplate={(path) => void handleExportAsTemplate(path)}
                onUploadThumbnail={handleUploadThumbnail}
                onRegenerateThumbnail={
                  onRegenerateThumbnail
                    ? (projectPath, projectName) =>
                        void handleRegenerateThumbnail(projectPath, projectName)
                    : undefined
                }
                regeneratingThumbnailProjectPath={regeneratingThumbnailProjectPath}
                onRemoveProject={setRemoveConfirm}
                onOpenFolder={openFolder}
                onNavigateUp={navigateUp}
                onNavigateRoot={() => setCurrentFolderId(null)}
                onRenameFolder={setRenamingFolder}
                onDeleteFolder={setDeleteFolderConfirm}
                pinnedSet={pinnedSet}
                onTogglePin={onTogglePin}
                onCreateProject={onCreateProject}
                onReorderProjects={handleReorderProjects}
                onDropProjectIntoFolder={handleDropProjectIntoFolder}
                onDropProjectToRoot={handleDropProjectToRoot}
                manualOrder={sortBy === 'manual' ? manualOrder : undefined}
                onMoveFolder={handleMoveFolder}
              />
            </>
          )}
        </section>

        <AgentsPanel />

        <DashboardPreferencesCard
          onOpenSettings={() => setShowSettings(true)}
          onOpenBugReports={bugReportModal.open}
          onOpenFeatureRequest={featureRequestModal.open}
          onOpenChangelog={() => changelogModal.open()}
        />

        <MachineToolsPanel />

        <div className="dashboard-bottom-spacer" aria-hidden />

        <ProjectThumbnailInput
          inputRef={thumbnailInputRef}
          onChange={(event) => void handleThumbnailFileSelected(event)}
        />

        <DashboardFolderModals
          isCreateOpen={showNewFolderModal}
          onCloseCreate={() => setShowNewFolderModal(false)}
          onCreate={handleCreateFolder}
          editingFolder={renamingFolder}
          onCloseEdit={() => setRenamingFolder(null)}
          onSaveEdit={handleSaveFolder}
        />

        {folderEditTargets && (
          <BulkFolderEditModal
            key={folderEditTargets.map((folder) => folder.id).join(':')}
            folders={folderEditTargets}
            onClose={closeFolderEdit}
            onSave={saveFolderEdit}
          />
        )}

        {/* Move to Folder Modal */}
        <MoveFolderModal
          isOpen={moveProject !== null}
          onClose={() => {
            setMoveProject(null);
            setMoveProjectFolderId(null);
          }}
          onSelect={handleMoveProject}
          projectName={moveProject?.name || ''}
          currentFolderId={moveProjectFolderId}
          parentFolderId={currentFolderId}
        />

        {/* Move to Workspace Modal */}
        <MoveWorkspaceModal
          isOpen={moveWorkspaceProject !== null}
          onClose={() => {
            setMoveWorkspaceProject(null);
            setMoveWorkspaceCurrentId(null);
          }}
          onSelect={handleMoveProjectToWorkspace}
          projectName={moveWorkspaceProject?.name || ''}
          currentAccountId={moveWorkspaceCurrentId}
        />

        {/* Rename Project Modal */}
        <RenameProjectModal
          isOpen={renameTarget !== null}
          onClose={() => setRenameTarget(null)}
          currentName={renameTarget?.name ?? ''}
          onRename={handleRename}
        />

        {/* Bulk Project Action Confirmation Modal */}
        {bulkConfirm && (
          <ProjectBulkActionConfirm
            confirm={bulkConfirm}
            loading={bulkActionLoading}
            onCancel={() => setBulkConfirm(null)}
            onConfirm={() => void handleBulkProjectAction(bulkConfirm)}
          />
        )}

        {/* Delete Project Confirmation Modal */}
        {deleteConfirm && (
          <ProjectActionConfirmModal
            title="Delete Files From Computer?"
            body={
              <>
                Permanently delete <strong>{deleteConfirm.name}</strong> from this computer?
              </>
            }
            hint="This removes the local project folder and its files. Use Remove from Ship Studio if you only want to hide it from the app."
            loading={deleting}
            confirmLabel="Delete files"
            loadingLabel="Deleting..."
            confirmVariant="danger"
            onCancel={() => setDeleteConfirm(null)}
            onConfirm={() => void handleDelete(deleteConfirm)}
          />
        )}

        {/* Remove Project Confirmation Modal */}
        {removeConfirm && (
          <ProjectActionConfirmModal
            title="Remove From Ship Studio?"
            body={
              <>
                Remove <strong>{removeConfirm.name}</strong> from Ship Studio?
              </>
            }
            hint="Your project folder and files will stay on this computer. You can add it back later with Import Project, Local Folder."
            loading={removing}
            confirmLabel="Remove from Ship Studio"
            loadingLabel="Removing..."
            confirmVariant="primary"
            onCancel={() => setRemoveConfirm(null)}
            onConfirm={() => void handleRemoveFromApp(removeConfirm)}
          />
        )}

        {/* Delete Folder Confirmation Modal */}
        {deleteFolderConfirm && (
          <ProjectActionConfirmModal
            title="Delete Folder?"
            body={
              <>
                Delete the folder <strong>{deleteFolderConfirm.name}</strong>?
              </>
            }
            hint="Projects in this folder will not be deleted. They will appear at the root level."
            loading={deletingFolder}
            confirmLabel="Delete"
            loadingLabel="Deleting..."
            confirmVariant="danger"
            onCancel={() => setDeleteFolderConfirm(null)}
            onConfirm={() => void handleDeleteFolder(deleteFolderConfirm)}
          />
        )}

        {/* Settings Modal */}
        <SettingsModal
          isOpen={showSettings}
          onClose={() => setShowSettings(false)}
          onDashboardHeaderHiddenChange={setDashboardHeaderHidden}
          onCalendarHiddenChange={setCalendarHidden}
          onSlackCtaHiddenChange={setSlackCtaHidden}
          onProjectsRootChanged={() => void loadProjects()}
        />

        {projectSettingsTarget && projectSettingsPort !== null && (
          <ProjectSettingsModal
            key={projectSettingsTarget.path}
            currentPort={projectSettingsPort}
            onSave={(port) => void handleSaveProjectSettings(port)}
          />
        )}

        {/* What's New Modal */}
        {/* ChangelogModal is mounted globally in <AppGlobalModals>. */}
      </div>
    </div>
  );
}
