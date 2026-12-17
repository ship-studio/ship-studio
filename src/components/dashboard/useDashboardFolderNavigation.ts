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
  const folderContentsLoading =
    currentFolderId !== null &&
    !Object.prototype.hasOwnProperty.call(folderMemberships, currentFolderId);

  useEffect(() => {
    if (!currentFolderId) return;

    let active = true;
    const folderId = currentFolderId;
    getFolderProjects(folderId)
      .then((projectPaths) => {
        if (active) setFolderMemberships((current) => ({ ...current, [folderId]: projectPaths }));
      })
      .catch((error) => {
        if (!active) return;
        const message = formatCommandError(asCommandError(error));
        logger.error('Failed to load folder contents', { folderId, error: message });
        setFolderMemberships((current) => ({ ...current, [folderId]: [] }));
        showToast(`Couldn’t load this folder: ${message}`, 'error');
      });

    return () => {
      active = false;
    };
  }, [currentFolderId, membershipVersion, showToast]);

  const refreshCurrentFolderMembership = useCallback(() => {
    setMembershipVersion((version) => version + 1);
  }, []);

  const navigateUp = useCallback(() => {
    setFolderTrail((currentTrail) => currentTrail.slice(0, -1));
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
    navigateUp,
    refreshCurrentFolderMembership,
  };
}
