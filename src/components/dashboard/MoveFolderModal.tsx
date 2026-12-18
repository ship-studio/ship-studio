/**
 * MoveFolderModal component for moving a project to a folder.
 *
 * Displays a list of available folders and an option to remove from folder.
 *
 * @module components/MoveFolderModal
 */

import { useState, useEffect, useMemo, useRef, type CSSProperties } from 'react';
import { listFolders, createFolder } from '../../lib/folders';
import type { FolderInfo } from '../../lib/folders';
import { FolderIcon, CheckIcon, PlusIcon } from '@/components/icons';
import { logger } from '../../lib/logger';
import { ModalFrame } from '../primitives/ModalFrame';
import { Button } from '../primitives/Button';
import { Spinner } from '../primitives/Spinner';
import { asCommandError, formatCommandError } from '../../lib/errors';
import { flattenFolders } from './folderTree';

/** Props for the MoveFolderModal component */
interface MoveFolderModalProps {
  /** Whether the modal is open */
  isOpen: boolean;
  /** Callback to close the modal */
  onClose: () => void;
  /** Callback when a folder is selected */
  onSelect: (folderId: string | null) => Promise<void>;
  /** Project name to display */
  projectName: string;
  /** Current folder ID (if project is in a folder) */
  currentFolderId: string | null;
  /** Folder under which a new destination folder should be created. */
  parentFolderId?: string | null;
}

export function MoveFolderModal({
  isOpen,
  onClose,
  onSelect,
  projectName,
  currentFolderId,
  parentFolderId = null,
}: MoveFolderModalProps) {
  const [folders, setFolders] = useState<FolderInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const newFolderInputRef = useRef<HTMLInputElement>(null);
  const loadSession = useRef(0);
  const folderOptions = useMemo(() => flattenFolders(folders), [folders]);

  const loadFolderOptions = (session: number) => {
    setLoading(true);
    setLoadError(null);
    listFolders()
      .then((folderList) => {
        if (loadSession.current === session) setFolders(folderList);
      })
      .catch((err) => {
        const message = formatCommandError(asCommandError(err));
        logger.error('Failed to load folders', { error: message });
        if (loadSession.current === session) setLoadError(message);
      })
      .finally(() => {
        if (loadSession.current === session) setLoading(false);
      });
  };

  // Load folders when modal opens
  useEffect(() => {
    if (isOpen) {
      const session = ++loadSession.current;
      const sessionRef = loadSession;
      setCreatingFolder(false);
      setNewFolderName('');
      setLoadError(null);
      setActionError(null);
      loadFolderOptions(session);

      return () => {
        if (sessionRef.current === session) sessionRef.current++;
      };
    }
  }, [isOpen]);

  // Focus input when entering create mode
  useEffect(() => {
    if (creatingFolder) {
      newFolderInputRef.current?.focus();
    }
  }, [creatingFolder]);

  const handleCreateFolder = async () => {
    const trimmed = newFolderName.trim();
    if (!trimmed) return;

    try {
      const folder = await createFolder(trimmed, parentFolderId);
      setNewFolderName('');
      setCreatingFolder(false);
      setActionError(null);
      // Move the project into the newly created folder
      await handleSelect(folder.id);
    } catch (err) {
      const message = formatCommandError(asCommandError(err));
      logger.error('Failed to create folder', { error: message });
      setActionError(`Couldn’t create folder: ${message}`);
    }
  };

  const handleSelect = async (folderId: string | null) => {
    if (selecting) return;

    setSelecting(true);
    setActionError(null);
    try {
      await onSelect(folderId);
      onClose();
    } catch (err) {
      const message = formatCommandError(asCommandError(err));
      logger.error('Failed to move project', { error: message });
      setActionError(`Couldn’t move project: ${message}`);
    } finally {
      setSelecting(false);
    }
  };

  const handleRetryLoad = () => {
    loadFolderOptions(loadSession.current);
  };

  return (
    <ModalFrame
      isOpen={isOpen}
      onClose={onClose}
      title="Move to Folder"
      className="move-folder-modal"
      dismissable={!selecting}
    >
      <div className="move-folder-modal-body">
        <p className="modal-subtitle">
          Move <strong>{projectName}</strong> to:
        </p>

        {loading ? (
          <div className="move-folder-loading">
            <Spinner size="lg" style={{ color: 'var(--text-muted)' }} />
          </div>
        ) : (
          <div className="move-folder-list">
            {loadError ? (
              <div className="move-folder-error" role="alert">
                <p>Couldn’t load folders: {loadError}</p>
                <Button variant="secondary" onClick={handleRetryLoad}>
                  Try again
                </Button>
              </div>
            ) : (
              <>
                {/* No Folder option */}
                <button
                  className={`move-folder-item ${currentFolderId === null ? 'active' : ''}`}
                  onClick={() => void handleSelect(null)}
                  disabled={selecting || currentFolderId === null}
                >
                  <span className="move-folder-item-name">No Folder (Root)</span>
                  {currentFolderId === null && <CheckIcon size={16} />}
                </button>

                {/* Folder options */}
                {folderOptions.map(({ folder, depth }) => (
                  <button
                    key={folder.id}
                    className={`move-folder-item ${currentFolderId === folder.id ? 'active' : ''}`}
                    style={{ '--folder-depth': depth } as CSSProperties}
                    onClick={() => void handleSelect(folder.id)}
                    disabled={selecting || currentFolderId === folder.id}
                  >
                    <FolderIcon size={16} />
                    <span className="move-folder-item-name">{folder.name}</span>
                    <span className="move-folder-item-count">
                      {folder.project_count} {folder.project_count === 1 ? 'project' : 'projects'}
                    </span>
                    {currentFolderId === folder.id && <CheckIcon size={16} />}
                  </button>
                ))}

                {/* New folder creation */}
                {creatingFolder ? (
                  <div className="move-folder-create-input">
                    <FolderIcon size={16} />
                    <input
                      ref={newFolderInputRef}
                      type="text"
                      value={newFolderName}
                      onChange={(e) => setNewFolderName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleCreateFolder();
                        if (e.key === 'Escape') {
                          setCreatingFolder(false);
                          setNewFolderName('');
                        }
                      }}
                      placeholder="Folder name"
                      maxLength={50}
                      aria-label="New folder name"
                    />
                    <Button
                      variant="primary"
                      size="compact"
                      className="move-folder-create-confirm"
                      type="button"
                      onClick={() => void handleCreateFolder()}
                      disabled={selecting || !newFolderName.trim()}
                    >
                      Create
                    </Button>
                  </div>
                ) : (
                  <button
                    className="move-folder-item move-folder-new-btn"
                    onClick={() => setCreatingFolder(true)}
                    disabled={selecting}
                  >
                    <PlusIcon size={16} />
                    <span className="move-folder-item-name">New Folder</span>
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {actionError && (
          <p className="form-error" role="alert">
            {actionError}
          </p>
        )}

        <div className="modal-actions">
          <Button variant="secondary" onClick={onClose} disabled={selecting}>
            Cancel
          </Button>
        </div>
      </div>
    </ModalFrame>
  );
}
