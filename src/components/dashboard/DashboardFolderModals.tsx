import type { FolderDetails, FolderInfo } from '../../lib/folders';
import { NewFolderModal } from './NewFolderModal';

interface DashboardFolderModalsProps {
  isCreateOpen: boolean;
  onCloseCreate: () => void;
  onCreate: (name: string, details: FolderDetails) => Promise<void>;
  editingFolder: FolderInfo | null;
  onCloseEdit: () => void;
  onSaveEdit: (name: string, details: FolderDetails) => Promise<void>;
}

/** Renders the create and edit folder dialogs for the dashboard. */
export function DashboardFolderModals({
  isCreateOpen,
  onCloseCreate,
  onCreate,
  editingFolder,
  onCloseEdit,
  onSaveEdit,
}: DashboardFolderModalsProps) {
  return (
    <>
      <NewFolderModal isOpen={isCreateOpen} onClose={onCloseCreate} onCreate={onCreate} />
      <NewFolderModal
        isOpen={editingFolder !== null}
        onClose={onCloseEdit}
        onCreate={onSaveEdit}
        initialName={editingFolder?.name || ''}
        initialDescription={editingFolder?.description}
        initialIcon={editingFolder?.icon}
        initialColor={editingFolder?.color}
        title="Edit Folder"
        buttonLabel="Save"
      />
    </>
  );
}
