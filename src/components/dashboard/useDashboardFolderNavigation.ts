import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getFolderProjects, type FolderInfo } from '../../lib/folders';
import { asCommandError, formatCommandError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { useOptionalToast } from '../../contexts/ToastContext';
import { getFolderPath } from './folderTree';

/** Owns the dashboard's current folder, hierarchy, and direct project membership. */
export function useDashboardFolderNavigation(folders: FolderInfo[]) {
  const [folderTrail, setFolderTrail] = useState<string[]>([]);
  const [membershipVersion, setMembershipVersion] = useState(0);
  const [folderMemberships, setFolderMemberships] = useState<Record<string, string[]>>({});
  const [membershipError, setMembershipError] = useState<{
    folderId: string;
    message: string;
  } | null>(null);
  const foldersRef = useRef(folders);
  useLayoutEffect(() => {
    foldersRef.current = folders;
  }, [folders]);
  const { showToast } = useOptionalToast();
  const currentFolderId = folderTrail[folderTrail.length - 1] ?? null;

  const setCurrentFolderId = useCallback((folderId: string | null) => {
    if (!folderId) {
      setFolderTrail([]);
      return;
    }
    setFolderTrail(getFolderPath(foldersRef.current, folderId).map((folder) => folder.id));
  }, []);

  const openFolder = useCallback((folderId: string) => {
    const availableFolders = foldersRef.current;
    const folder = availableFolders.find((candidate) => candidate.id === folderId);
    const path = getFolderPath(availableFolders, folderId);
    if (!folder || path.length === 0) return;

    setFolderTrail((currentTrail) => {
      const parentId = currentTrail[currentTrail.length - 1] ?? null;
      if ((folder.parent_id ?? null) === parentId) {
        return [...currentTrail, folderId];
      }
      return path.map((entry) => entry.id);
    });
  }, []);

  const folderPath = useMemo(
    () => getFolderPath(folders, currentFolderId),
    [currentFolderId, folders]
  );
  const currentFolder = folderPath[folderPath.length - 1] ?? null;
  const parentFolderId = currentFolder?.parent_id ?? null;
  const childFolders = useMemo(
    () => folders.filter((folder) => (folder.parent_id ?? null) === currentFolderId),
    [currentFolderId, folders]
  );
  const folderProjectPaths = currentFolderId ? (folderMemberships[currentFolderId] ?? []) : [];
  const folderContentsError =
    membershipError?.folderId === currentFolderId ? membershipError.message : null;
  const folderContentsLoading =
    currentFolderId !== null &&
    !folderContentsError &&
    !Object.prototype.hasOwnProperty.call(folderMemberships, currentFolderId);

  useEffect(() => {
    if (!currentFolderId) return;

    let active = true;
    const folderId = currentFolderId;
    getFolderProjects(folderId)
      .then((projectPaths) => {
        if (active) {
          setFolderMemberships((current) => ({ ...current, [folderId]: projectPaths }));
          setMembershipError((current) => (current?.folderId === folderId ? null : current));
        }
      })
      .catch((error) => {
        if (!active) return;
        const message = formatCommandError(asCommandError(error));
        logger.error('Failed to load folder contents', { folderId, error: message });
        setMembershipError({ folderId, message });
        showToast(`Couldn’t refresh this folder: ${message}`, 'error', {
          label: 'Try again',
          onClick: () => setMembershipVersion((version) => version + 1),
        });
      });

    return () => {
      active = false;
    };
  }, [currentFolderId, membershipVersion, showToast]);

  const refreshCurrentFolderMembership = useCallback(() => {
    setMembershipVersion((version) => version + 1);
  }, []);

  const navigateUp = useCallback(() => {
    setFolderTrail((trail) => {
      const folderId = trail[trail.length - 1];
      const folder = foldersRef.current.find((candidate) => candidate.id === folderId);
      return folder
        ? getFolderPath(foldersRef.current, folder.parent_id ?? null).map(({ id }) => id)
        : [];
    });
  }, []);

  return {
    currentFolderId,
    setCurrentFolderId,
    openFolder,
    currentFolder,
    folderPath,
    parentFolderId,
    parentFolder: folderPath.length > 1 ? folderPath[folderPath.length - 2] : null,
    childFolders,
    folderProjectPaths,
    folderContentsLoading,
    folderContentsError,
    navigateUp,
    refreshCurrentFolderMembership,
  };
}
