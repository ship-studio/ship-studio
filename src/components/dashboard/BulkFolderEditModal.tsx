import { useMemo, useState, type CSSProperties, type FormEvent } from 'react';
import { Button } from '../primitives/Button';
import { ModalFrame } from '../primitives/ModalFrame';
import { useAsyncState } from '../../hooks/useAsyncState';
import {
  FOLDER_DESCRIPTION_MAX_LENGTH,
  type FolderDetails,
  type FolderInfo,
} from '../../lib/folders';
import { FOLDER_COLORS, FOLDER_ICONS } from './folderAppearance';
import { describeBulkFolderEditResult, type BulkFolderEditResult } from './bulkFolderEdit';

interface BulkFolderEditModalProps {
  folders: FolderInfo[];
  onClose: () => void;
  onSave: (details: FolderDetails) => Promise<BulkFolderEditResult>;
}

type DescriptionMode = 'unchanged' | 'set' | 'clear';
const limitDescription = (value: string) =>
  Array.from(value).slice(0, FOLDER_DESCRIPTION_MAX_LENGTH).join('');

/** Applies shared folder appearance and description choices to selected folders. */
export function BulkFolderEditModal({ folders, onClose, onSave }: BulkFolderEditModalProps) {
  const [descriptionMode, setDescriptionMode] = useState<DescriptionMode>('unchanged');
  const [description, setDescription] = useState('');
  const [icon, setIcon] = useState<string | null | undefined>(undefined);
  const [color, setColor] = useState<string | null | undefined>(undefined);

  const saveState = useAsyncState<BulkFolderEditResult, [FolderDetails]>(onSave);
  const details = useMemo<FolderDetails>(() => {
    const next: FolderDetails = {};
    if (descriptionMode === 'clear') next.description = null;
    if (descriptionMode === 'set') next.description = description.trim();
    if (icon !== undefined) next.icon = icon;
    if (color !== undefined) next.color = color;
    return next;
  }, [color, description, descriptionMode, icon]);
  const hasChanges = Object.keys(details).length > 0;
  const descriptionLength = Array.from(description).length;
  const operationError = saveState.data?.errorMessage
    ? describeBulkFolderEditResult(saveState.data, folders.length)
    : null;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!hasChanges || saveState.isLoading) return;
    const result = await saveState.execute(details);
    if (result && !result.errorMessage) onClose();
  };

  return (
    <ModalFrame
      isOpen={folders.length > 0}
      onClose={onClose}
      title={`Edit ${folders.length} ${folders.length === 1 ? 'Folder' : 'Folders'}`}
      dismissable={!saveState.isLoading}
    >
      <form
        className="folder-modal bulk-folder-edit"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <p className="bulk-folder-edit-scope">
          Names stay the same. Only fields you change here will be applied.
        </p>

        <fieldset className="folder-modal-fieldset">
          <legend>Icon</legend>
          <div className="folder-modal-options">
            <button
              type="button"
              className="folder-modal-option folder-modal-none"
              aria-pressed={icon === undefined}
              onClick={() => setIcon(undefined)}
              disabled={saveState.isLoading}
            >
              Unchanged
            </button>
            <button
              type="button"
              className="folder-modal-option folder-modal-none"
              aria-pressed={icon === null}
              onClick={() => setIcon(null)}
              disabled={saveState.isLoading}
            >
              None
            </button>
            {Object.entries(FOLDER_ICONS).map(([key, Icon]) => (
              <button
                key={key}
                type="button"
                className="folder-modal-option folder-modal-icon-option"
                aria-label={`${key} icon`}
                aria-pressed={icon === key}
                onClick={() => setIcon(key)}
                disabled={saveState.isLoading}
              >
                <Icon size={16} aria-hidden="true" />
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className="folder-modal-fieldset">
          <legend>Colour</legend>
          <div className="folder-modal-options">
            <button
              type="button"
              className="folder-modal-option folder-modal-none"
              aria-pressed={color === undefined}
              onClick={() => setColor(undefined)}
              disabled={saveState.isLoading}
            >
              Unchanged
            </button>
            <button
              type="button"
              className="folder-modal-option folder-modal-none"
              aria-pressed={color === null}
              onClick={() => setColor(null)}
              disabled={saveState.isLoading}
            >
              Default
            </button>
            {Object.entries(FOLDER_COLORS).map(([key, value]) => (
              <button
                key={key}
                type="button"
                className="folder-modal-option folder-modal-color-option"
                style={{ '--folder-swatch-color': value } as CSSProperties}
                aria-label={`${key} colour`}
                aria-pressed={color === key}
                onClick={() => setColor(key)}
                disabled={saveState.isLoading}
              />
            ))}
          </div>
        </fieldset>

        <fieldset className="folder-modal-fieldset bulk-folder-edit-description">
          <legend>Description</legend>
          <div
            className="bulk-folder-edit-description-modes"
            role="group"
            aria-label="Description update"
          >
            {(['unchanged', 'set', 'clear'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className="folder-modal-option folder-modal-none"
                aria-pressed={descriptionMode === mode}
                onClick={() => setDescriptionMode(mode)}
                disabled={saveState.isLoading}
              >
                {mode === 'unchanged' ? 'Unchanged' : mode === 'set' ? 'Set for all' : 'Clear'}
              </button>
            ))}
          </div>
          {descriptionMode === 'set' && (
            <>
              <input
                id="bulk-folder-description"
                type="text"
                value={description}
                onChange={(event) => setDescription(limitDescription(event.target.value))}
                placeholder="A short note about these folders"
                disabled={saveState.isLoading}
                aria-describedby="bulk-folder-description-count"
              />
              <div
                className="folder-modal-counter"
                id="bulk-folder-description-count"
                aria-live="polite"
              >
                {descriptionLength}/{FOLDER_DESCRIPTION_MAX_LENGTH}
              </div>
            </>
          )}
        </fieldset>

        {saveState.error && (
          <p className="form-error" role="alert">
            {saveState.error.message}
          </p>
        )}
        {operationError && (
          <p className="form-error" role="alert">
            {operationError}
          </p>
        )}

        <div className="modal-actions">
          <Button
            variant="secondary"
            type="button"
            onClick={onClose}
            disabled={saveState.isLoading}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            disabled={
              !hasChanges ||
              saveState.isLoading ||
              (descriptionMode === 'set' && description.trim().length === 0)
            }
          >
            {saveState.isLoading ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>
    </ModalFrame>
  );
}
