/**
 * Hook for managing screenshot capture state and handlers.
 *
 * Encapsulates: viewport capture, full-page capture, crop mode,
 * screenshot preview, periodic thumbnail capture, and retry logic.
 */

import { useState, useRef, useCallback, useEffect, type RefObject } from 'react';
import type { PreviewHandle } from '../components/preview/Preview';
import { invoke } from '@tauri-apps/api/core';
import { logger } from '../lib/logger';
import { trackEvent } from '../lib/analytics';
import { getThumbnailsEnabled, setThumbnailsEnabled } from '../lib/settings';
import { getProjectChangeFingerprint } from '../lib/ide';
import { decideAutoCapture, isPermissionDenialError } from '../lib/thumbnailGate';
import {
  asCommandError,
  formatCommandError,
  isExpectedCommandError,
  isProjectFolderGoneError,
} from '../lib/errors';

/** Backend rejection meaning a capture for this project is already running
 *  (the backend's per-project in-flight guard, issue #387). Not a failure —
 *  the periodic timer will try again; retrying immediately would just keep
 *  bouncing off the guard and end in a logged "failed after retries". */
function isCaptureInFlightError(error: unknown): boolean {
  return formatCommandError(asCommandError(error)).includes('already in progress');
}

/** Delay after page load before capturing screenshot (8 seconds to allow Next.js/Vite to fully compile) */
const SCREENSHOT_DELAY_MS = 8000;
/** Maximum number of retry attempts for thumbnail capture */
const SCREENSHOT_MAX_RETRIES = 5;
/** Delay between retry attempts (3 seconds) */
const SCREENSHOT_RETRY_DELAY_MS = 3000;
/** Interval between automatic screenshot captures (5 minutes) */
const SCREENSHOT_INTERVAL_MS = 5 * 60 * 1000;

interface UseScreenshotManagementParams {
  previewRef: RefObject<PreviewHandle | null>;
  /** The current project's dev-server port, or null when no port is
   *  affirmatively known for it. Capture writes into the project's own
   *  `.shipstudio/thumbnail.png`, so a guessed/fallback port here would
   *  screenshot whatever server happens to answer it — possibly another
   *  project's — and file it under the wrong project. Null skips capture. */
  devServerPort: number | null;
  pasteToActiveTerminal: (text: string) => void;
  currentProjectPathRef: RefObject<string | null>;
  withThumbnailServer: (
    projectPath: string,
    projectName: string,
    capture: (port: number) => Promise<void>
  ) => Promise<void>;
}

/** Image data returned after a manual project-thumbnail capture. */
export interface ProjectThumbnailCaptureResult {
  thumbnailData: string | null;
  /** True only when the returned image data differs from the previous image. */
  changed: boolean;
}

export function useScreenshotManagement({
  previewRef,
  devServerPort,
  pasteToActiveTerminal,
  currentProjectPathRef,
  withThumbnailServer,
}: UseScreenshotManagementParams) {
  // Read the port through a ref at capture time. The 5-minute interval and
  // its retry timers hold long-lived closures — a closed-over port would go
  // stale the moment the server moves, and the stale port may belong to a
  // different project by then.
  const devServerPortRef = useRef(devServerPort);
  devServerPortRef.current = devServerPort;
  // Capture state
  const [isCapturing, setIsCapturing] = useState(false);
  const [regeneratingThumbnailProjectPath, setRegeneratingThumbnailProjectPath] = useState<
    string | null
  >(null);
  const manualThumbnailCaptureInFlightRef = useRef(false);
  const [isCropMode, setIsCropMode] = useState(false);
  const [isCropCapturing, setIsCropCapturing] = useState(false);
  const [isFullPageCapturing, setIsFullPageCapturing] = useState(false);

  // Screenshot preview state
  const [screenshotPreviewPath, setScreenshotPreviewPath] = useState<string | null>(null);
  const [showScreenshotModal, setShowScreenshotModal] = useState(false);

  // Refs for periodic capture and session tracking
  const screenshotIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const captureSessionIdRef = useRef<number>(0);
  const capturedFingerprintRef = useRef<{ projectPath: string; fingerprint: string } | null>(null);
  const pausedProjectPathRef = useRef<string | null>(null);

  // First-run consent for auto-capture (#160). The macOS "record screen
  // content" prompt must never appear without context, so the first automatic
  // capture is deferred behind an in-app explainer. Manual captures (camera
  // button, crop) are intentionally NOT gated — a user clicking the camera has
  // clear intent, and that click is an obvious cause for the OS prompt.
  const [showThumbnailConsent, setShowThumbnailConsent] = useState(false);
  const pendingConsentCaptureRef = useRef<{ projectPath: string; sessionId: number } | null>(null);
  // Dismissing the explainer without answering (ESC / overlay click) defers
  // the question for this session instead of nagging every 5 minutes.
  const consentDeferredThisSessionRef = useRef(false);

  // Capture viewport screenshot and paste path into terminal
  const handleCaptureScreenshot = useCallback(async () => {
    if (isCapturing || !previewRef.current) return;

    setIsCapturing(true);
    try {
      const filePath = await previewRef.current.captureForClaude();
      if (filePath) {
        const quotedPath = filePath.includes(' ') ? `"${filePath}"` : filePath;
        pasteToActiveTerminal(quotedPath);
        setScreenshotPreviewPath(filePath);
      }
    } finally {
      setIsCapturing(false);
    }
  }, [isCapturing, previewRef, pasteToActiveTerminal]);

  // Capture full page screenshot
  const handleCaptureFullPage = useCallback(async () => {
    if (isFullPageCapturing || !previewRef.current) return;

    setIsFullPageCapturing(true);
    try {
      const filePath = await previewRef.current.captureFullPage();
      if (filePath) {
        const quotedPath = filePath.includes(' ') ? `"${filePath}"` : filePath;
        pasteToActiveTerminal(quotedPath);
        setScreenshotPreviewPath(filePath);
      }
    } finally {
      setIsFullPageCapturing(false);
    }
  }, [isFullPageCapturing, previewRef, pasteToActiveTerminal]);

  // Crop mode handlers
  const handleCropStart = useCallback(() => {
    setIsCropMode(false);
    setIsCropCapturing(true);
  }, []);

  const handleCropComplete = useCallback(
    (filePath: string | null) => {
      setIsCropCapturing(false);
      if (filePath) {
        const quotedPath = filePath.includes(' ') ? `"${filePath}"` : filePath;
        pasteToActiveTerminal(quotedPath);
        setScreenshotPreviewPath(filePath);
      }
    },
    [pasteToActiveTerminal]
  );

  const handleCropCancel = useCallback(() => {
    setIsCropMode(false);
    setIsCropCapturing(false);
  }, []);

  // Manual capture is separate from scheduled capture: the server helper
  // verifies readiness and owns temporary startup/cleanup. User intent bypasses
  // auto-capture consent, scheduling, and retry policy. Comparing returned
  // image data avoids claiming a locked custom thumbnail was regenerated.
  const regenerateProjectThumbnail = useCallback(
    async (
      projectPath: string,
      projectName: string
    ): Promise<ProjectThumbnailCaptureResult | null> => {
      if (!projectPath.trim() || !projectName.trim()) {
        throw new Error('A project path and name are required to capture a thumbnail');
      }
      if (manualThumbnailCaptureInFlightRef.current) return null;

      manualThumbnailCaptureInFlightRef.current = true;
      setRegeneratingThumbnailProjectPath(projectPath);
      try {
        let thumbnailData: string | null = null;
        let published = false;
        await withThumbnailServer(projectPath, projectName, async (port) => {
          const publication = await invoke<{ path: string; published: boolean }>(
            'capture_project_thumbnail',
            {
              projectPath,
              url: `http://localhost:${port}`,
            }
          );
          published = publication.published;
          thumbnailData = await invoke<string | null>('get_project_thumbnail', {
            projectPath,
          });
        });
        return {
          thumbnailData,
          changed: published && thumbnailData !== null,
        };
      } finally {
        manualThumbnailCaptureInFlightRef.current = false;
        setRegeneratingThumbnailProjectPath(null);
      }
    },
    [withThumbnailServer]
  );

  // Background thumbnail capture with retry logic
  const captureScreenshot = useCallback(
    async (
      projectPath: string,
      sessionId: number,
      attempt: number = 1,
      recurring: boolean = false
    ) => {
      if (captureSessionIdRef.current !== sessionId) {
        logger.info('[Thumbnail] Skipping - session cancelled (project changed)', {
          expectedSession: sessionId,
          currentSession: captureSessionIdRef.current,
        });
        return;
      }
      if (!previewRef.current?.isServerReady()) {
        logger.info('[Thumbnail] Skipping - dev server not ready');
        return;
      }
      if (currentProjectPathRef.current !== projectPath) {
        logger.info('[Thumbnail] Skipping - project mismatch', {
          expected: projectPath,
          current: currentProjectPathRef.current,
        });
        return;
      }
      const port = devServerPortRef.current;
      if (port === null) {
        logger.info('[Thumbnail] Skipping - no port affirmatively known for project', {
          projectPath,
        });
        return;
      }
      const decision = decideAutoCapture(await getThumbnailsEnabled());
      if (decision === 'skip') {
        logger.info('[Thumbnail] Skipping - thumbnails disabled in Settings');
        return;
      }
      if (decision === 'ask') {
        if (!consentDeferredThisSessionRef.current) {
          logger.info('[Thumbnail] Deferring - asking for thumbnail consent first');
          pendingConsentCaptureRef.current = { projectPath, sessionId };
          setShowThumbnailConsent(true);
        }
        return;
      }
      if (
        captureSessionIdRef.current !== sessionId ||
        currentProjectPathRef.current !== projectPath ||
        devServerPortRef.current !== port
      ) {
        return;
      }
      let captureFingerprint: string | null = null;
      try {
        captureFingerprint = await getProjectChangeFingerprint(projectPath);
      } catch (error) {
        // Thumbnail capture can still work when freshness metadata cannot be
        // read. Leaving the baseline unset lets the next scheduled check retry.
        logger.debug('[Thumbnail] Could not read project change fingerprint', {
          projectPath,
          error,
        });
      }
      if (
        captureSessionIdRef.current !== sessionId ||
        currentProjectPathRef.current !== projectPath ||
        devServerPortRef.current !== port
      ) {
        return;
      }
      const captured = capturedFingerprintRef.current;
      if (recurring && captured?.projectPath === projectPath) {
        if (captureFingerprint !== null && captured.fingerprint === captureFingerprint) return;
      }
      // Load the dev-server root in a fresh desktop viewport. The live iframe
      // can be scrolled, resized, selected or covered by editor overlays.
      try {
        logger.info('[Thumbnail] Capturing now', {
          projectPath,
          port,
          attempt,
          sessionId,
        });
        await invoke('capture_project_thumbnail', {
          projectPath,
          url: `http://localhost:${port}`,
        });
        if (
          captureFingerprint !== null &&
          captureSessionIdRef.current === sessionId &&
          currentProjectPathRef.current === projectPath &&
          devServerPortRef.current === port
        ) {
          capturedFingerprintRef.current = { projectPath, fingerprint: captureFingerprint };
        }
        logger.info('Thumbnail captured successfully', { projectPath, attempt });
      } catch (error) {
        if (isCaptureInFlightError(error)) {
          logger.info('[Thumbnail] Skipping - a capture for this project is already in progress');
          return;
        }
        if (isPermissionDenialError(error)) {
          // Denied at the OS level. Persist the opt-out so background capture
          // never re-triggers the macOS prompt; re-enable via Settings →
          // Project thumbnails (after allowing Ship Studio in System Settings
          // → Privacy & Security → Screen Recording).
          logger.error('[Thumbnail] Permission denied - disabling auto-capture', { error });
          void setThumbnailsEnabled(false);
          return;
        }
        if (isProjectFolderGoneError(error)) {
          // The project's folder vanished while its session stayed hot —
          // retrying can't succeed, and the 5-minute interval would re-burn
          // 5 attempts forever with no user-facing signal (issue #300).
          // Cancel the session and stop the schedule for this project;
          // reopening it goes through the dashboard's missing-folder
          // recovery (#266).
          logger.warn('[Thumbnail] Project folder no longer exists — stopping auto-capture', {
            projectPath,
          });
          captureSessionIdRef.current++;
          pausedProjectPathRef.current = null;
          if (screenshotIntervalRef.current) {
            clearInterval(screenshotIntervalRef.current);
            screenshotIntervalRef.current = null;
          }
          return;
        }
        if (captureSessionIdRef.current !== sessionId) {
          logger.info('[Thumbnail] Skipping retry - session cancelled');
          return;
        }
        if (attempt < SCREENSHOT_MAX_RETRIES) {
          logger.info('[Thumbnail] Capture failed, will retry', {
            error,
            attempt,
            maxRetries: SCREENSHOT_MAX_RETRIES,
            retryInMs: SCREENSHOT_RETRY_DELAY_MS,
          });
          setTimeout(() => {
            void captureScreenshot(projectPath, sessionId, attempt + 1);
          }, SCREENSHOT_RETRY_DELAY_MS);
        } else {
          // A failure the backend classified Expected ("…will be retried
          // automatically") is an environment state the 5-minute timer
          // retries, not a bug to file (issue #969).
          logger[isExpectedCommandError(error) ? 'warn' : 'error'](
            'Failed to capture thumbnail after retries',
            { error, attempts: attempt }
          );
        }
      }
    },
    [previewRef, currentProjectPathRef]
  );

  // Called when preview server signals it's ready
  const handlePreviewReady = useCallback(
    (projectPath: string) => {
      const sessionId = ++captureSessionIdRef.current;
      logger.info('[Thumbnail] Preview ready, scheduling capture', {
        projectPath,
        sessionId,
        delayMs: SCREENSHOT_DELAY_MS,
      });
      setTimeout(() => {
        void captureScreenshot(projectPath, sessionId);
      }, SCREENSHOT_DELAY_MS);
    },
    [captureScreenshot]
  );

  // User answered the thumbnail explainer. Persist the choice, then run the
  // deferred capture on "Allow" (its session guards handle project changes).
  const resolveThumbnailConsent = useCallback(
    async (allowed: boolean) => {
      setShowThumbnailConsent(false);
      const pending = pendingConsentCaptureRef.current;
      pendingConsentCaptureRef.current = null;
      // Persist before capturing — captureScreenshot re-reads the consent.
      await setThumbnailsEnabled(allowed);
      void trackEvent('thumbnail_consent_answered', { allowed });
      if (allowed && pending) {
        void captureScreenshot(pending.projectPath, pending.sessionId);
      }
    },
    [captureScreenshot]
  );

  // Explainer dismissed without an answer: don't persist anything, just stop
  // asking until the next launch (auto-capture stays deferred meanwhile).
  const dismissThumbnailConsent = useCallback(() => {
    setShowThumbnailConsent(false);
    pendingConsentCaptureRef.current = null;
    consentDeferredThisSessionRef.current = true;
  }, []);

  // Start periodic screenshot interval for a project
  const startScreenshotInterval = useCallback(
    (projectPath: string) => {
      if (screenshotIntervalRef.current) {
        clearInterval(screenshotIntervalRef.current);
      }
      pausedProjectPathRef.current = null;
      screenshotIntervalRef.current = setInterval(() => {
        if (currentProjectPathRef.current === projectPath) {
          void captureScreenshot(projectPath, captureSessionIdRef.current, 1, true);
        }
      }, SCREENSHOT_INTERVAL_MS);
    },
    [captureScreenshot, currentProjectPathRef]
  );

  // Clear screenshot interval and cancel pending captures
  const clearScreenshotInterval = useCallback(() => {
    if (screenshotIntervalRef.current) {
      clearInterval(screenshotIntervalRef.current);
      screenshotIntervalRef.current = null;
    }
    pausedProjectPathRef.current = null;
    captureSessionIdRef.current++;
  }, []);

  // Pause screenshot interval when window is backgrounded, resume when visible
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        // Pause: remember which project was being captured, then clear
        if (screenshotIntervalRef.current) {
          pausedProjectPathRef.current = currentProjectPathRef.current;
          clearInterval(screenshotIntervalRef.current);
          screenshotIntervalRef.current = null;
        }
      } else {
        // Resume: restart interval if we had one paused
        const projectPath = pausedProjectPathRef.current;
        if (projectPath && currentProjectPathRef.current === projectPath) {
          startScreenshotInterval(projectPath);
        } else {
          pausedProjectPathRef.current = null;
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [currentProjectPathRef, startScreenshotInterval]);

  return {
    // State
    isCapturing,
    regeneratingThumbnailProjectPath,
    isRegeneratingThumbnail: regeneratingThumbnailProjectPath !== null,
    isCropMode,
    setIsCropMode,
    isCropCapturing,
    isFullPageCapturing,
    screenshotPreviewPath,
    setScreenshotPreviewPath,
    showScreenshotModal,
    setShowScreenshotModal,

    // Handlers
    handleCaptureScreenshot,
    handleCaptureFullPage,
    handleCropStart,
    handleCropComplete,
    handleCropCancel,
    handlePreviewReady,
    regenerateProjectThumbnail,

    // First-run consent for auto-capture (#160)
    showThumbnailConsent,
    resolveThumbnailConsent,
    dismissThumbnailConsent,

    // Interval management (for handleSelectProject / handleBackToProjects)
    startScreenshotInterval,
    clearScreenshotInterval,
  };
}
