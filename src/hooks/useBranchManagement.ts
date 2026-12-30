/**
 * Hook for git branch state and operations.
 *
 * Manages: current branch, branch list, pull requests, uncommitted changes,
 * branch switching, pulling latest from the remote, conflict resolution,
 * periodic git status polling, and publish error handling.
 *
 * @module hooks/useBranchManagement
 */

import { useState, useEffect, useCallback, useRef, type RefObject } from 'react';
import {
  BranchInfo,
  PullRequestInfo,
  listBranches,
  listPullRequests,
  getCurrentBranch,
  switchBranch,
  pullAndMerge,
} from '../lib/branches';
import { getChangedFiles, ChangedFile } from '../lib/git';
import { invoke } from '@tauri-apps/api/core';
import { logger } from '../lib/logger';
import {
  asCommandError,
  formatCommandError,
  humanizeGitError,
  isMissingUpstreamError,
  isRecognizedGitFailure,
} from '../lib/errors';
import { hasConflicts } from '../lib/conflicts';
import { trackEvent, trackError } from '../lib/analytics';
import type { PreviewHandle } from '../components/preview/Preview';
import type { HealthTabPanelRef } from '../components/code/HealthTabPanel';
import { usePolling } from './usePolling';
import type { Project } from '../lib/project';

export interface UseBranchManagementParams {
  currentProject: Project | null;
  previewRef: RefObject<PreviewHandle | null>;
  healthPanelRef: RefObject<HealthTabPanelRef | null>;
  showToast: (message: string, type?: 'success' | 'error' | 'info') => void;
  fetchBranchInfoExternal?: (projectPath: string) => Promise<void>;
}

export function useBranchManagement({
  currentProject,
  previewRef,
  healthPanelRef,
  showToast,
}: UseBranchManagementParams) {
  // Branch management state
  const [currentBranch, setCurrentBranch] = useState<string | null>(null);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [openPRs, setOpenPRs] = useState<PullRequestInfo[]>([]);
  const [hasUncommittedChanges, setHasUncommittedChanges] = useState(false);
  const [changedFiles, setChangedFiles] = useState<ChangedFile[]>([]);
  const [showSubmitReview, setShowSubmitReview] = useState<string | null>(null);
  const [isBranchSwitching, setIsBranchSwitching] = useState(false);
  const [gitError, setGitError] = useState<{
    errorType: 'push_rejected' | 'auth_error' | 'merge_conflict' | 'generic';
    message: string;
    branchName: string;
  } | null>(null);

  // Conflict resolution modal state
  const [showConflictResolution, setShowConflictResolution] = useState(false);
  // Whether the repository is actually mid-merge. Distinct from
  // `showConflictResolution`, which is only whether the resolution UI is on
  // screen — a distinction that matters because anything gated on "are there
  // conflicts" must be true BEFORE the panel opens, not after it.
  const [repoHasConflicts, setRepoHasConflicts] = useState(false);

  // Pull-latest state (the small sync button beside the branch indicator)
  const [isPulling, setIsPulling] = useState(false);

  // Fetch branch info for a project
  const fetchBranchInfo = useCallback(async (projectPath: string) => {
    try {
      const [branch, branchList] = await Promise.all([
        getCurrentBranch(projectPath).catch(() => null),
        listBranches(projectPath).catch(() => []),
      ]);
      setCurrentBranch(branch);
      setBranches(branchList);

      // Fetch open PRs for branch status display (non-blocking)
      void listPullRequests(projectPath)
        .then((prs) => setOpenPRs(prs.filter((pr) => pr.state === 'OPEN')))
        .catch(() => setOpenPRs([]));

      // Check for uncommitted changes using the backend
      void invoke<boolean>('check_git_has_changes', { projectPath })
        .then((hasChanges) => setHasUncommittedChanges(hasChanges))
        .catch(() => setHasUncommittedChanges(false));
    } catch (e) {
      logger.error('Failed to fetch branch info', { error: e });
      setCurrentBranch(null);
      setBranches([]);
    }
  }, []);

  // Use a ref for currentBranch in the polling callback to avoid recreating the
  // interval every time the branch changes (which tears down and restarts polling).
  const currentBranchRef = useRef(currentBranch);
  currentBranchRef.current = currentBranch;

  // Track previous hasChanges state to detect external pushes (agent/CLI)
  const hadChangesRef = useRef(false);

  // Track branch-switch timeouts so they can be cancelled on unmount or re-switch
  const branchSwitchTimers = useRef<ReturnType<typeof setTimeout>[]>([]);

  // Check git status (called periodically to sync with CLI changes)
  const checkGitStatus = useCallback(
    async (projectPath: string) => {
      try {
        const [branch, hasChanges, files, conflicted] = await Promise.all([
          getCurrentBranch(projectPath).catch(() => null),
          invoke<boolean>('check_git_has_changes', { projectPath }).catch(() => false),
          getChangedFiles(projectPath).catch(() => []),
          // A merge can be started outside the app — by the user in a terminal,
          // or by their agent — so this is polled like the branch itself rather
          // than only being set by the flows in this file.
          hasConflicts(projectPath).catch(() => false),
        ]);

        // Update branch if changed (e.g., user switched via CLI/agent)
        if (branch && branch !== currentBranchRef.current) {
          setCurrentBranch(branch);
          void trackEvent('branch_switched', { source: 'external', $screen_name: 'Workspace' });
          // Refresh full branch list when branch changes
          void listBranches(projectPath)
            .then(setBranches)
            .catch((err) => logger.warn('Failed to refresh branch list', { error: err }));
        }

        // Detect external push: had changes before, now synced, same branch
        if (hadChangesRef.current && !hasChanges && branch === currentBranchRef.current) {
          void trackEvent('branch_published', { source: 'external', $screen_name: 'Workspace' });
        }
        hadChangesRef.current = hasChanges;

        setHasUncommittedChanges(hasChanges);
        setChangedFiles(files);
        setRepoHasConflicts(conflicted);
      } catch (e) {
        // Silently ignore errors during periodic checks
        logger.warn('Error checking git status', { error: e });
      }
    },
    [] // stable — reads currentBranch from ref
  );

  // Track tab visibility so polling pauses when the window is hidden
  const [isTabVisible, setIsTabVisible] = useState(() =>
    typeof document === 'undefined' ? true : !document.hidden
  );
  useEffect(() => {
    const handler = () => setIsTabVisible(!document.hidden);
    document.addEventListener('visibilitychange', handler);
    return () => document.removeEventListener('visibilitychange', handler);
  }, []);

  // Refresh the full branch list when the window/tab regains focus, so git
  // changes made outside the app (returning from a browser, GitHub, another
  // app) show up without a manual refresh. Throttled to avoid spamming on rapid
  // focus/blur. (Same-window changes, e.g. the agent terminal, don't fire focus
  // — the graph's refresh button covers those.)
  const lastFocusRefresh = useRef(0);
  useEffect(() => {
    const refreshOnFocus = () => {
      if (document.hidden) return;
      const path = currentProject?.path;
      if (!path) return;
      const now = Date.now();
      if (now - lastFocusRefresh.current < 3000) return;
      lastFocusRefresh.current = now;
      void fetchBranchInfo(path);
    };
    window.addEventListener('focus', refreshOnFocus);
    document.addEventListener('visibilitychange', refreshOnFocus);
    return () => {
      window.removeEventListener('focus', refreshOnFocus);
      document.removeEventListener('visibilitychange', refreshOnFocus);
    };
  }, [currentProject, fetchBranchInfo]);

  // Periodically check git status when a project is open and window is focused
  const projectPath = currentProject?.path ?? null;
  usePolling(
    async () => {
      if (projectPath) {
        await checkGitStatus(projectPath);
      }
    },
    {
      intervalMs: 10000,
      enabled: !!projectPath && isTabVisible,
      name: 'branchManagement.checkGitStatus',
    }
  );

  // Clear branch-switch timers on unmount
  useEffect(() => {
    return () => {
      branchSwitchTimers.current.forEach(clearTimeout);
    };
  }, []);

  // Handle branch switch
  const handleBranchSwitch = useCallback(
    async (branchName: string) => {
      setIsBranchSwitching(true);
      setCurrentBranch(branchName);
      // Reset uncommitted changes immediately - will be updated by fetchBranchInfo
      setHasUncommittedChanges(false);
      if (currentProject) {
        await fetchBranchInfo(currentProject.path);
        // Re-assert: fetchBranchInfo may have set stale cached branch data
        setCurrentBranch(branchName);
      }
      // Clear any pending timers from a previous branch switch
      branchSwitchTimers.current.forEach(clearTimeout);
      // Refresh preview after Next.js has time to detect file changes and rebuild
      branchSwitchTimers.current = [
        setTimeout(() => previewRef.current?.refresh(), 300),
        setTimeout(() => {
          previewRef.current?.refresh();
          setIsBranchSwitching(false);
        }, 2500),
        // Run health checks after branch switch (give files time to settle)
        setTimeout(() => {
          void healthPanelRef.current?.refreshScripts();
          void healthPanelRef.current?.runAllChecks();
        }, 1000),
      ];
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- previewRef and healthPanelRef are stable refs
    [currentProject, fetchBranchInfo]
  );

  // Pull the latest changes from GitHub (standard `git pull`, merge strategy).
  // Conflicts route into the same resolution flow PR conflicts use.
  const handlePullLatest = useCallback(async () => {
    if (!currentProject || isPulling) return;
    setIsPulling(true);
    try {
      const summary = await pullAndMerge(currentProject.path);
      const upToDate = /already up to date/i.test(summary);
      void trackEvent('git_pulled', {
        result: upToDate ? 'up_to_date' : 'pulled',
        $screen_name: 'Workspace',
      });
      if (upToDate) {
        showToast('Already up to date with GitHub', 'success');
      } else {
        showToast('Pulled the latest changes from GitHub', 'success');
        // New files just landed — give the dev server a moment, then refresh
        // the preview (same rhythm as a branch switch).
        branchSwitchTimers.current.push(setTimeout(() => previewRef.current?.refresh(), 300));
      }
      await checkGitStatus(currentProject.path);
      void fetchBranchInfo(currentProject.path);
    } catch (e) {
      const message = formatCommandError(asCommandError(e));
      if (message.includes('MERGE_CONFLICT')) {
        void trackEvent('git_pulled', { result: 'merge_conflict', $screen_name: 'Workspace' });
        logger.warn('Pull produced merge conflicts', { message });
        setShowConflictResolution(true);
      } else if (isMissingUpstreamError(e)) {
        // Expected, by-design refusal (unpushed branch) — info toast + warn
        // log, NOT the error channels: error toasts and logger.error both
        // auto-file bug reports, and this isn't a bug (issue #600).
        logger.warn('Pull skipped: branch has no upstream', { message });
        showToast(
          `This branch isn't on GitHub yet, so there's nothing to pull — push it first. (git said: ${message})`,
          'info'
        );
      } else if (/would be overwritten by (merge|checkout)/i.test(message)) {
        // Git refused because the incoming commits touch files with local
        // uncommitted edits. Nothing was changed — the working tree is safe.
        // Same expected classification as above (issue #600).
        logger.warn('Pull refused: local changes would be overwritten', { message });
        showToast(
          `The pull would overwrite unsaved changes, so git stopped — nothing was touched. Push (or discard) your changes first, then pull again. (git said: ${message})`,
          'info'
        );
      } else if (/not currently on a branch/i.test(message)) {
        // Detached HEAD: there is no current branch to pull. The backend
        // already classifies this as expected (issue #1233); keep it off the
        // error/bug-report path here too.
        logger.warn('Pull skipped: HEAD is detached', { message });
        showToast(
          `You're not on a branch, so there's nothing to pull — check out a branch first. (git said: ${message})`,
          'info'
        );
      } else {
        logger.error('Pull failed', { message });
        trackError('git_pull', e, 'Workspace');
        showToast(`Pull failed: ${message}`, 'error');
      }
    } finally {
      setIsPulling(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- previewRef is a stable ref
  }, [currentProject, isPulling, showToast, checkGitStatus, fetchBranchInfo]);

  // Handle publish error
  const handlePublishError = useCallback(
    (error: string, errorType: 'push_rejected' | 'auth_error' | 'merge_conflict' | 'generic') => {
      if (currentBranch) {
        setGitError({
          errorType,
          message: error,
          branchName: currentBranch,
        });
      }
    },
    [currentBranch]
  );

  // Handle opening conflict resolution modal
  // For PR conflicts: switch to head branch, merge base branch, then show UI
  const handleResolveConflicts = useCallback(
    async (headBranch?: string, baseBranch?: string) => {
      setGitError(null);

      if (!currentProject) return;

      // If we have branch info, we're resolving PR conflicts
      if (headBranch && baseBranch) {
        try {
          showToast('Preparing to resolve conflicts...', 'success');

          // Switch to the PR's head branch
          const switchResult = await switchBranch(currentProject.path, headBranch, true);
          if (!switchResult.success) {
            // Humanize the raw git stderr — worktree collisions and friends
            // must not surface as raw fatals (issue #607; humanizeGitError
            // falls back to the raw detail when it recognizes nothing). Only
            // explain ourselves when git gave no detail at all.
            const detail = switchResult.error
              ? humanizeGitError(switchResult.error, { branch: headBranch })
              : '(git reported failure with no detail — check for uncommitted changes)';
            // Recognized states (the PR's head branch deleted on GitHub, a
            // worktree collision, unsaved changes) are anticipated conditions
            // the backend already classified Expected — an 'error' toast here
            // re-reports them through toast telemetry (issue #843). Mirror the
            // merge-failure branch below: info + warn for recognized causes.
            const recognized =
              !!switchResult.error &&
              isRecognizedGitFailure(switchResult.error, { branch: headBranch });
            if (recognized) {
              logger.warn('Switch for conflict resolution refused for a recognized reason', {
                message: switchResult.error,
              });
            }
            showToast(
              `Couldn't switch to "${headBranch}": ${detail}`,
              recognized ? 'info' : 'error'
            );
            return;
          }

          // Update current branch state
          setCurrentBranch(headBranch);

          // Merge the base branch to create conflicts locally
          try {
            await pullAndMerge(currentProject.path, baseBranch);
            // If merge succeeds without conflicts, we're done
            showToast('Branch is up to date, no conflicts!', 'success');
            void fetchBranchInfo(currentProject.path);
            return;
          } catch (e) {
            const errorMsg = formatCommandError(asCommandError(e));
            if (errorMsg.includes('MERGE_CONFLICT')) {
              // Conflicts created locally - show the UI
              setShowConflictResolution(true);
            } else if (isRecognizedGitFailure(e, { branch: headBranch, base: baseBranch })) {
              // A recognized, anticipated state — e.g. `origin/<base>` no
              // longer resolving because the remote branch was deleted or the
              // fetch didn't complete ("not something we can merge", issue
              // #674). The backend classified it Expected; an 'error' toast
              // here would re-report it through toast telemetry. Surface the
              // humanized cause as info + warn log instead.
              const humanized = humanizeGitError(e, { branch: headBranch, base: baseBranch });
              logger.warn('Merge for conflict resolution refused for a recognized reason', {
                message: errorMsg,
              });
              showToast(humanized, 'info');
            } else {
              showToast(`Failed to merge: ${errorMsg}`, 'error');
            }
          }
        } catch (e) {
          const errorMsg = formatCommandError(asCommandError(e));
          showToast(`Error: ${errorMsg}`, 'error');
        }
      } else {
        // Direct conflict resolution (e.g., from GitErrorHandler after a failed push)
        setShowConflictResolution(true);
      }
    },
    [currentProject, showToast, fetchBranchInfo]
  );

  // Handle conflict resolution completed
  const handleConflictsResolved = useCallback(() => {
    setShowConflictResolution(false);
    if (currentProject) {
      void fetchBranchInfo(currentProject.path);
    }
  }, [currentProject, fetchBranchInfo]);

  // Clear all branch state (used when navigating back to projects)
  const clearBranchState = useCallback(() => {
    setCurrentBranch(null);
    setBranches([]);
    setHasUncommittedChanges(false);
    setChangedFiles([]);
  }, []);

  return {
    // State
    currentBranch,
    setCurrentBranch,
    branches,
    openPRs,
    hasUncommittedChanges,
    changedFiles,
    showSubmitReview,
    setShowSubmitReview,
    isBranchSwitching,
    isPulling,
    gitError,
    setGitError,
    showConflictResolution,
    repoHasConflicts,
    setShowConflictResolution,

    // Functions
    fetchBranchInfo,
    checkGitStatus,
    handleBranchSwitch,
    handlePullLatest,
    handlePublishError,
    handleResolveConflicts,
    handleConflictsResolved,
    clearBranchState,
  };
}
