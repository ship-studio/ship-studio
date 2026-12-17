import { useMemo } from 'react';
import type { FolderInfo } from '../../lib/folders';
import type { SortOption } from './SearchAndSort';
import { applyManualProjectOrder } from './projectOrder';
import type { ProjectWithThumbnail } from './useProjectListData';

interface Options {
  projects: ProjectWithThumbnail[];
  folders: FolderInfo[];
  childFolders: FolderInfo[];
  filedPaths: ReadonlySet<string>;
  folderProjectPaths: string[];
  currentFolderId: string | null;
  searchQuery: string;
  sortBy: SortOption;
  manualOrder: string[];
}

/** Builds the direct project and folder membership shown for one dashboard scope. */
export function useDashboardFolderItems({
  projects,
  folders,
  childFolders,
  filedPaths,
  folderProjectPaths,
  currentFolderId,
  searchQuery,
  sortBy,
  manualOrder,
}: Options) {
  const filteredProjects = useMemo(() => {
    const visibleProjects = currentFolderId
      ? projects.filter((project) => folderProjectPaths.includes(project.path))
      : projects.filter((project) => !filedPaths.has(project.path));
    let result = searchQuery ? [...projects] : [...visibleProjects];

    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      result = result.filter(
        (project) =>
          project.name.toLowerCase().includes(query) || project.path.toLowerCase().includes(query)
      );
    }

    if (sortBy === 'manual') return applyManualProjectOrder(result, manualOrder);

    return result.sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (!a.last_opened && !b.last_opened) return a.name.localeCompare(b.name);
      if (!a.last_opened) return 1;
      if (!b.last_opened) return -1;
      return b.last_opened - a.last_opened;
    });
  }, [currentFolderId, filedPaths, folderProjectPaths, manualOrder, projects, searchQuery, sortBy]);

  const filteredFolders = useMemo(() => {
    if (!searchQuery || currentFolderId) return childFolders;
    const query = searchQuery.toLowerCase();
    return folders.filter((folder) => folder.name.toLowerCase().includes(query));
  }, [childFolders, currentFolderId, folders, searchQuery]);

  return {
    filteredProjects,
    filteredFolders,
    totalCount: filteredProjects.length + filteredFolders.length,
  };
}
