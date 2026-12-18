/** Create or edit a dashboard folder's name and appearance. */

import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { Button } from '../primitives/Button';
import { ModalFrame } from '../primitives/ModalFrame';
import { asCommandError, formatCommandError } from '../../lib/errors';
import { FOLDER_COLORS, FOLDER_ICONS } from './folderAppearance';
import { FOLDER_DESCRIPTION_MAX_LENGTH, type FolderDetails } from '../../lib/folders';

interface NewFolderModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreate: (name: string, details: FolderDetails) => Promise<void>;
  initialName?: string;
  initialDescription?: string | null;
  initialIcon?: string | null;
  initialColor?: string | null;
  title?: string;
  buttonLabel?: string;
}

const codepoints = (value: string) => Array.from(value);
const limitDescription = (value: string) =>
  codepoints(value.replace(/[\r\n]+/g, ' '))
    .slice(0, FOLDER_DESCRIPTION_MAX_LENGTH)
    .join('');

/** Modal for creating or updating a folder's name, description, icon, and colour. */
export function NewFolderModal({
  isOpen,
  onClose,
  onCreate,
  initialName = '',
  initialDescription = '',
  initialIcon = null,
  initialColor = null,
  title = 'New Folder',
  buttonLabel = 'Create',
}: NewFolderModalProps) {
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState(initialDescription ?? '');
  const [icon, setIcon] = useState<string | null>(initialIcon);
  const [color, setColor] = useState<string | null>(initialColor);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    setName(initialName);
    setDescription(limitDescription(initialDescription ?? ''));
    setIcon(initialIcon);
    setColor(initialColor);
    setError(null);
    setLoading(false);
    const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => window.clearTimeout(focusTimer);
  }, [isOpen, initialColor, initialDescription, initialIcon, initialName]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Folder name is required');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await onCreate(trimmedName, {
        description: limitDescription(description).trim() || null,
        icon,
        color,
      });
      onClose();
    } catch (err) {
      setError(formatCommandError(asCommandError(err)));
    } finally {
      setLoading(false);
    }
  };

  const descriptionLength = codepoints(description).length;

  return (
    <ModalFrame isOpen={isOpen} onClose={onClose} title={title} dismissable={!loading}>
      <form className="folder-modal" onSubmit={(event) => void handleSubmit(event)}>
        <div className="form-group">
          <label htmlFor="folder-name">Folder name</label>
          <input
            ref={inputRef}
            id="folder-name"
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="My Projects"
            disabled={loading}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
          />
        </div>

        <div className="form-group">
          <label htmlFor="folder-description">
            Description <span>Optional</span>
          </label>
          <input
            id="folder-description"
            type="text"
            value={description}
            onChange={(event) => setDescription(limitDescription(event.target.value))}
            placeholder="A short note about this folder"
            disabled={loading}
            aria-describedby="folder-description-count"
          />
          <div className="folder-modal-counter" id="folder-description-count" aria-live="polite">
            {descriptionLength}/{FOLDER_DESCRIPTION_MAX_LENGTH}
          </div>
        </div>

        <fieldset className="folder-modal-fieldset">
          <legend>
            Icon <span>Optional</span>
          </legend>
          <div className="folder-modal-options">
            <button
              type="button"
              className="folder-modal-option folder-modal-none"
              aria-pressed={icon === null}
              onClick={() => setIcon(null)}
              disabled={loading}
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
                disabled={loading}
              >
                <Icon size={16} aria-hidden="true" />
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className="folder-modal-fieldset">
          <legend>
            Colour <span>Optional</span>
          </legend>
          <div className="folder-modal-options">
            <button
              type="button"
              className="folder-modal-option folder-modal-none"
              aria-pressed={color === null}
              onClick={() => setColor(null)}
              disabled={loading}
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
                disabled={loading}
              />
            ))}
          </div>
        </fieldset>

        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <Button variant="secondary" type="button" onClick={onClose} disabled={loading}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" disabled={loading || !name.trim()}>
            {loading ? 'Saving...' : buttonLabel}
          </Button>
        </div>
      </form>
    </ModalFrame>
  );
}
