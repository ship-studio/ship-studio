/**
 * FolderCard component that displays a folder in the dashboard grid.
 *
 * Shows a layered folder preview, folder name, and project count.
 * Provides click to open folder view and context menu for folder actions.
 *
 * @module components/FolderCard
 */

import { memo, useId, type CSSProperties } from 'react';
import type { FolderInfo } from '../../lib/folders';
import { ArrowLeftIcon, ArrowUpIcon, EditIcon, TrashIcon } from '@/components/icons';
import { FOLDER_COLORS, FOLDER_ICONS } from './folderAppearance';
import { FolderArtwork } from './FolderArtwork';
import { Dropdown, DropdownItem } from '../primitives/Dropdown';
import { IconButton } from '../primitives/IconButton';
import { Button } from '../primitives/Button';

/** Props for the FolderCard component */
interface FolderCardProps {
  /** Folder data including name, project count, and preview thumbnails */
  folder: FolderInfo;
  /** Callback when the card is clicked to open the folder */
  onOpen: () => void;
  /** Callback when folder editing is requested */
  onRename: () => void;
  /** Callback when delete is requested */
  onDelete: () => void;
  /** Move this nested folder into its containing folder's parent. */
  onMoveUp?: () => void;
  /** Render an in-card navigation action for the folder currently being browsed. */
  onBack?: () => void;
  /** Jump directly to the dashboard root for nested folders. */
  onNavigateRoot?: () => void;
  /** Name of the parent destination shown to assistive technology. */
  backLabel?: string;
  /** Disable the back action while the grid is moving. */
  backDisabled?: boolean;
}

export const FolderCard = memo(function FolderCard({
  folder,
  onOpen,
  onRename,
  onDelete,
  onMoveUp,
  onBack,
  onNavigateRoot,
  backLabel = 'All Projects',
  backDisabled = false,
}: FolderCardProps) {
  const descriptionId = useId();
  const thumbnails = folder.preview_thumbnails
    .filter((thumbnail): thumbnail is string => Boolean(thumbnail))
    .slice(0, 4);
  const description = typeof folder.description === 'string' ? folder.description : undefined;
  const iconKey = typeof folder.icon === 'string' ? folder.icon : undefined;
  const colorKey = typeof folder.color === 'string' ? folder.color : undefined;
  const FolderIcon =
    iconKey !== undefined && Object.keys(FOLDER_ICONS).includes(iconKey)
      ? FOLDER_ICONS[iconKey as keyof typeof FOLDER_ICONS]
      : undefined;
  const appearanceColor =
    colorKey !== undefined && Object.keys(FOLDER_COLORS).includes(colorKey)
      ? FOLDER_COLORS[colorKey as keyof typeof FOLDER_COLORS]
      : undefined;
  const appearanceStyle = appearanceColor
    ? ({ '--folder-color': appearanceColor } as CSSProperties)
    : undefined;
  const appearanceClass = appearanceColor ? ' folder-card--tinted' : '';

  return (
    <div className={`folder-card${appearanceClass}`} style={appearanceStyle}>
      <div className="folder-card-thumbnail-wrap">
        <button
          type="button"
          className="folder-card-thumbnail"
          onClick={onOpen}
          aria-label={onBack ? `Back to ${backLabel}` : `Open folder ${folder.name}`}
          aria-describedby={description && !onBack ? descriptionId : undefined}
          aria-disabled={onBack ? backDisabled : undefined}
        >
          <FolderArtwork
            folderId={folder.id}
            thumbnails={onBack ? [] : thumbnails}
            FolderIcon={onNavigateRoot ? undefined : FolderIcon}
          />
        </button>
        {onBack && (
          <Button
            variant="ghost"
            size="compact"
            className="folder-card-back-button"
            leftIcon={<ArrowLeftIcon size={14} />}
            aria-label={`Back to ${backLabel}`}
            aria-disabled={backDisabled}
            onClick={onBack}
          >
            Back
          </Button>
        )}
        {onNavigateRoot && (
          <Button
            variant="secondary"
            size="compact"
            className="folder-card-root-button"
            aria-label="Back to All Projects"
            aria-disabled={backDisabled}
            onClick={onNavigateRoot}
          >
            All Projects
          </Button>
        )}
      </div>
      <div className="project-card-info folder-card-info">
        <div className="project-card-details folder-card-details">
          <div className="folder-card-heading">
            <span className="project-card-name folder-card-name text-style-body-medium">
              {folder.name}
            </span>
          </div>
          <span className="project-card-meta folder-card-count text-style-body-medium">
            {folder.project_count} {folder.project_count === 1 ? 'project' : 'projects'}
          </span>
        </div>
        <div className="project-card-menu-container">
          <Dropdown
            align="right"
            portal
            trigger={(p) => (
              <IconButton
                variant="ghost"
                icon={
                  <span className="project-grid-menu-dots" aria-hidden="true">
                    •••
                  </span>
                }
                title="Folder options"
                aria-label="Folder options"
                {...p}
              />
            )}
          >
            {onMoveUp && (
              <DropdownItem
                icon={<ArrowUpIcon size={14} />}
                onSelect={() =>
                  void Promise.resolve()
                    .then(onMoveUp)
                    .catch(() => undefined)
                }
              >
                Move up one level
              </DropdownItem>
            )}
            <DropdownItem icon={<EditIcon size={14} />} onSelect={onRename}>
              Edit folder
            </DropdownItem>
            <DropdownItem variant="danger" icon={<TrashIcon size={14} />} onSelect={onDelete}>
              Delete
            </DropdownItem>
          </Dropdown>
        </div>
      </div>
      {description && !onBack && (
        <div id={descriptionId} className="folder-card-description" role="tooltip">
          {description}
        </div>
      )}
    </div>
  );
});
