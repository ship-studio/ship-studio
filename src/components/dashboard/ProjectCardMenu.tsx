/**
 * ProjectCardMenu component - dropdown menu for project card actions.
 *
 * Provides options for:
 * - Toggling main branch warning
 * - Moving to folder / exporting as template
 * - Removing the project from Ship Studio or deleting local files
 *
 * @module components/ProjectCardMenu
 */

import {
  TrashIcon,
  MoveToFolderIcon,
  PinIcon,
  WarningIcon,
  TemplateIcon,
  CloseIcon,
  ImageUploadIcon,
  EditFieldIcon,
  MoveToWorkspaceIcon,
  SettingsIcon,
  ResetIcon,
} from '@/components/icons';
import { Dropdown, DropdownItem, DropdownDivider } from '../primitives/Dropdown';
import { IconButton } from '../primitives/IconButton';

interface ProjectCardMenuProps {
  /** Callback to open settings for this project */
  onOpenSettings?: () => void;
  /** Whether main branch warning is hidden */
  hideMainBranchWarning: boolean;
  /** Callback when main branch warning toggle is clicked */
  onToggleMainBranchWarning: (hidden: boolean) => void;
  /** Callback to rename the project (non-external projects only). When omitted,
   *  the "Rename project" item is hidden. */
  onRename?: () => void;
  /** Callback to move project to a folder */
  onMoveToFolder?: () => void;
  /** Callback to move project to a different workspace */
  onMoveToWorkspace?: () => void;
  /** Callback to export project as a template zip */
  onExportAsTemplate?: () => void;
  /** Callback to upload a custom thumbnail image. When set, shows the
   *  "Upload new thumbnail" item; the parent owns the file picker. */
  onUploadThumbnail?: () => void;
  /** Regenerate this project's thumbnail. */
  onRegenerateThumbnail?: () => void;
  /** Whether this project's thumbnail is currently being regenerated. */
  isRegeneratingThumbnail?: boolean;
  /** Whether any dashboard thumbnail capture is currently in progress. */
  isThumbnailCaptureInProgress?: boolean;
  /** Callback when deleting files from disk is clicked */
  onDelete: () => void;
  /** Whether this is an external project */
  isExternal?: boolean;
  /** Callback when remove from Ship Studio is clicked */
  onRemove?: () => void;
  /** Whether the project is currently pinned to the rail. Optional — when
   *  omitted, the pin/unpin row is hidden entirely (legacy callers). */
  isPinned?: boolean;
  /** Toggle pin state. Receives the desired new state. */
  onTogglePin?: (pinned: boolean) => void | Promise<void>;
}

export function ProjectCardMenu({
  onOpenSettings,
  hideMainBranchWarning,
  onToggleMainBranchWarning,
  onRename,
  onMoveToFolder,
  onMoveToWorkspace,
  onExportAsTemplate,
  onUploadThumbnail,
  onRegenerateThumbnail,
  isRegeneratingThumbnail = false,
  isThumbnailCaptureInProgress = false,
  onDelete,
  isExternal,
  onRemove,
  isPinned,
  onTogglePin,
}: ProjectCardMenuProps) {
  return (
    <div className="project-card-menu-container">
      <Dropdown
        align="right"
        portal
        menuClassName="project-card-menu"
        trigger={(p) => (
          <IconButton
            variant="ghost"
            icon={
              <span className="project-grid-menu-dots" aria-hidden="true">
                •••
              </span>
            }
            title="Project options"
            aria-label="Project options"
            {...p}
          />
        )}
      >
        {onOpenSettings && (
          <DropdownItem icon={<SettingsIcon size={14} />} onSelect={onOpenSettings}>
            <span>Project Settings</span>
          </DropdownItem>
        )}
        <DropdownItem
          icon={<WarningIcon size={14} />}
          onSelect={() => onToggleMainBranchWarning(!hideMainBranchWarning)}
        >
          <span>Main branch warning</span>
          <span className={`toggle-indicator ${!hideMainBranchWarning ? 'on' : 'off'}`}>
            {!hideMainBranchWarning ? 'ON' : 'OFF'}
          </span>
        </DropdownItem>
        {onRename && !isExternal && (
          <DropdownItem icon={<EditFieldIcon size={14} />} onSelect={onRename}>
            <span>Rename project</span>
          </DropdownItem>
        )}
        {onMoveToFolder && (
          <DropdownItem icon={<MoveToFolderIcon size={14} />} onSelect={onMoveToFolder}>
            <span>Move to folder</span>
          </DropdownItem>
        )}
        {onMoveToWorkspace && (
          <DropdownItem icon={<MoveToWorkspaceIcon size={14} />} onSelect={onMoveToWorkspace}>
            <span>Move to workspace</span>
          </DropdownItem>
        )}
        {onExportAsTemplate && (
          <DropdownItem icon={<TemplateIcon size={14} />} onSelect={onExportAsTemplate}>
            <span>Export as template</span>
          </DropdownItem>
        )}
        {onUploadThumbnail && (
          <DropdownItem icon={<ImageUploadIcon size={14} />} onSelect={onUploadThumbnail}>
            <span>Upload new thumbnail</span>
          </DropdownItem>
        )}
        {onRegenerateThumbnail && (
          <DropdownItem
            icon={<ResetIcon size={14} />}
            onSelect={onRegenerateThumbnail}
            disabled={isThumbnailCaptureInProgress}
          >
            <span>
              {isRegeneratingThumbnail ? 'Regenerating thumbnail…' : 'Regenerate thumbnail'}
            </span>
          </DropdownItem>
        )}
        {onTogglePin && (
          <DropdownItem
            icon={<PinIcon size={14} />}
            onSelect={() => {
              void onTogglePin(!isPinned);
            }}
          >
            <span>{isPinned ? 'Unpin from sidebar' : 'Pin to sidebar'}</span>
          </DropdownItem>
        )}
        <DropdownDivider />
        {onRemove && (
          <DropdownItem icon={<CloseIcon size={14} />} onSelect={onRemove}>
            <span>Remove from Ship Studio</span>
          </DropdownItem>
        )}
        {!isExternal && (
          <DropdownItem variant="danger" icon={<TrashIcon size={14} />} onSelect={onDelete}>
            <span>Delete files from computer</span>
          </DropdownItem>
        )}
      </Dropdown>
    </div>
  );
}
