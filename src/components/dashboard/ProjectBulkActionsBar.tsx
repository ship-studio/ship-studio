/** Compact mixed-selection controls rendered in the projects heading toolbar. */

import { Button } from '../primitives/Button';
import { CloseIcon, EditIcon, TrashIcon } from '@/components/icons';

export interface ProjectBulkActionsBarProps {
  selectedCount: number;
  selectedProjectCount: number;
  selectedFolderCount: number;
  selectedIncludesExternalProject: boolean;
  onClear: () => void;
  onEditFolders: () => void;
  onRemoveProjects: () => void;
  onDeleteProjects: () => void;
}

/** Renders selection counts and actions with each action's item scope explicit. */
export function ProjectBulkActionsBar({
  selectedCount,
  selectedProjectCount,
  selectedFolderCount,
  selectedIncludesExternalProject,
  onClear,
  onEditFolders,
  onRemoveProjects,
  onDeleteProjects,
}: ProjectBulkActionsBarProps) {
  if (selectedCount === 0) return null;

  return (
    <div className="project-bulk-actions" role="toolbar" aria-label="Selected item actions">
      <strong className="project-bulk-actions-summary">{selectedCount} selected</strong>
      <Button
        variant="ghost"
        size="compact"
        className="project-bulk-action-button"
        leftIcon={<CloseIcon size={14} />}
        aria-label="Clear selection"
        title="Clear selection"
        onClick={onClear}
      >
        <span className="project-bulk-action-label">Clear</span>
      </Button>
      {selectedFolderCount > 0 && (
        <Button
          variant="default"
          size="compact"
          className="project-bulk-action-button"
          leftIcon={<EditIcon size={14} />}
          aria-label={`Edit ${selectedFolderCount} selected ${selectedFolderCount === 1 ? 'folder' : 'folders'}`}
          title={`Edit ${selectedFolderCount} selected ${selectedFolderCount === 1 ? 'folder' : 'folders'}`}
          onClick={onEditFolders}
        >
          <span className="project-bulk-action-label">Edit folders · {selectedFolderCount}</span>
        </Button>
      )}
      {selectedProjectCount > 0 && (
        <>
          <Button
            variant="secondary"
            size="compact"
            className="project-bulk-action-button"
            leftIcon={<CloseIcon size={14} />}
            aria-label={`Remove ${selectedProjectCount} selected ${selectedProjectCount === 1 ? 'project' : 'projects'} from Ship Studio`}
            title={`Remove ${selectedProjectCount} selected ${selectedProjectCount === 1 ? 'project' : 'projects'} from Ship Studio`}
            onClick={onRemoveProjects}
          >
            <span className="project-bulk-action-label">
              Remove projects · {selectedProjectCount}
            </span>
          </Button>
          <Button
            variant="danger"
            size="compact"
            className="project-bulk-action-button"
            leftIcon={<TrashIcon size={14} />}
            disabled={selectedIncludesExternalProject}
            aria-label={`Delete ${selectedProjectCount} selected project ${selectedProjectCount === 1 ? 'folder' : 'folders'} from this computer`}
            title={
              selectedIncludesExternalProject
                ? 'External projects can only be removed from Ship Studio'
                : `Delete ${selectedProjectCount} selected project ${selectedProjectCount === 1 ? 'folder' : 'folders'} from this computer`
            }
            onClick={onDeleteProjects}
          >
            <span className="project-bulk-action-label">Delete files · {selectedProjectCount}</span>
          </Button>
        </>
      )}
    </div>
  );
}
