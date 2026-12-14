/**
 * Code browser tab container component.
 *
 * Syntax-highlighted code viewer backed by the workspace Files panel state.
 */

import { CodeViewer } from './CodeViewer';
import { ProjectActionConfirmModal } from '../dashboard/ProjectActionConfirmModal';
import { EditIcon } from '@/components/icons';
import type { CodeRevealTarget } from '../../lib/code';
import { useCommands } from '../../commands/useCommands';
import { useSharedFileTree } from './FileTreeContext';

interface CodeTabProps {
  projectPath: string;
  onSendToAgent?: (text: string) => void;
  /** Jump-to-code target: open this file and highlight/scroll to the line. */
  revealTarget?: CodeRevealTarget | null;
}

export function CodeTab({ projectPath, onSendToAgent, revealTarget }: CodeTabProps) {
  const {
    selectedFilePath,
    fileContent,
    isLoadingFile,
    fileError,
    isEditing,
    draft,
    isDirty,
    isSaving,
    saveError,
    cancelEdit,
    updateDraft,
    saveFile,
    editModeEnabled,
    setEditMode,
    pendingAction,
    confirmPendingAction,
    cancelPendingAction,
  } = useSharedFileTree();

  // Expose the persisted edit-mode toggle in the command palette (the palette is
  // a contract — every user-facing feature registers its primary action).
  useCommands(
    () => [
      {
        id: 'code.toggleEdit',
        title: editModeEnabled ? 'Disable code editing' : 'Enable code editing',
        subtitle: 'Code tab — switch between read-only and live editing',
        icon: <EditIcon size={14} />,
        category: 'action',
        when: 'project',
        keywords: ['edit', 'code', 'editor', 'read only', 'write', 'ide'],
        run: () => setEditMode(!editModeEnabled),
      },
    ],
    [editModeEnabled, setEditMode]
  );

  return (
    <div className="code-tab">
      <div className="code-tab-viewer">
        <CodeViewer
          projectPath={projectPath}
          filePath={selectedFilePath}
          fileContent={fileContent}
          isLoading={isLoadingFile}
          error={fileError}
          onSendToAgent={onSendToAgent}
          revealLine={
            revealTarget && revealTarget.file === selectedFilePath && !isLoadingFile
              ? revealTarget.line
              : null
          }
          revealRequestId={
            revealTarget && revealTarget.file === selectedFilePath && !isLoadingFile
              ? revealTarget.requestId
              : null
          }
          revealRange={
            revealTarget && revealTarget.file === selectedFilePath && !isLoadingFile
              ? revealTarget.range
              : null
          }
          isEditing={isEditing}
          draft={draft}
          isDirty={isDirty}
          isSaving={isSaving}
          saveError={saveError}
          onCancelEdit={cancelEdit}
          onDraftChange={updateDraft}
          onSave={saveFile}
          editModeEnabled={editModeEnabled}
          onToggleEditMode={setEditMode}
        />
      </div>
      {pendingAction && (
        <ProjectActionConfirmModal
          title="Discard unsaved changes?"
          body={
            <span style={{ display: 'block', marginBottom: 'var(--spacing-md)' }}>
              {pendingAction.kind === 'switch'
                ? 'You have unsaved changes in this file. Switching files will discard them.'
                : 'You have unsaved changes. Turning off Edit mode will discard them.'}
            </span>
          }
          hint="This can’t be undone."
          loading={false}
          confirmLabel="Discard changes"
          loadingLabel="Discarding…"
          confirmVariant="danger"
          onCancel={cancelPendingAction}
          onConfirm={confirmPendingAction}
        />
      )}
    </div>
  );
}
