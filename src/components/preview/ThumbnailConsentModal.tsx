/**
 * ThumbnailConsentModal - first-run explainer shown before the first automatic
 * project-thumbnail capture (#160).
 *
 * This modal explains that thumbnails come from fresh desktop loads of each
 * project's homepage, independently of the live preview, and lets the user
 * opt in or out. Manual screenshot-button captures are intentionally not
 * gated by this modal.
 *
 * @module components/preview/ThumbnailConsentModal
 */

import { ModalFrame } from '../primitives/ModalFrame';
import { Button } from '../primitives/Button';

interface ThumbnailConsentModalProps {
  isOpen: boolean;
  /** "Allow thumbnails" — persists opt-in and runs the deferred capture. */
  onAllow: () => void;
  /** "No thumbnails" — persists opt-out; auto-capture never runs. */
  onDeny: () => void;
  /** ESC / overlay click — no persisted answer, ask again next launch. */
  onDismiss: () => void;
}

export function ThumbnailConsentModal({
  isOpen,
  onAllow,
  onDeny,
  onDismiss,
}: ThumbnailConsentModalProps) {
  return (
    <ModalFrame
      isOpen={isOpen}
      onClose={onDismiss}
      title="Preview thumbnails"
      className="thumbnail-consent-modal"
    >
      <div className="thumbnail-consent-body">
        <p>
          Ship Studio loads a fresh desktop view of each project&rsquo;s homepage in the background,
          saves the thumbnail locally in the project, and refreshes it after edits.
        </p>
        <p>No screen recording permission is needed.</p>
        <div className="thumbnail-consent-actions">
          <Button variant="ghost" onClick={onDeny}>
            No thumbnails
          </Button>
          <Button variant="primary" onClick={onAllow}>
            Allow thumbnails
          </Button>
        </div>
      </div>
    </ModalFrame>
  );
}
