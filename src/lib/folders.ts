/**
 * Folder management utilities for organizing projects.
 *
 * Provides functions for:
 * - Creating, renaming, and deleting folders
 * - Moving projects between folders
 * - Listing folders with preview thumbnails
 *
 * @module lib/folders
 */

import { invoke } from '@tauri-apps/api/core';

/** Maximum description length after trimming, measured in Unicode code points. */
export const FOLDER_DESCRIPTION_MAX_LENGTH = 56;

/** Optional descriptive and visual metadata for a folder. */
export interface FolderDetails {
  description?: string | null;
  icon?: string | null;
  color?: string | null;
}

/** A folder containing multiple projects */
export interface Folder extends FolderDetails {
  /** Unique folder ID */
  id: string;
  /** Display name */
  name: string;
  /** Parent folder ID, or null when this folder is at the dashboard root */
  parent_id?: string | null;
  /** Array of project paths in this folder */
  project_paths: string[];
  /** Unix timestamp (ms) when folder was created */
  created_at: number;
  /** Unix timestamp (ms) when folder was last updated */
  updated_at: number;
}

/** Folder info for dashboard display with preview thumbnails */
export interface FolderInfo extends FolderDetails {
  /** Unique folder ID */
  id: string;
  /** Display name */
  name: string;
  /** Parent folder ID, or null when this folder is at the dashboard root */
  parent_id?: string | null;
  /** Number of projects in the folder */
  project_count: number;
  /** Up to 4 base64-encoded thumbnails for grid preview */
  preview_thumbnails: (string | null)[];
  /** Unix timestamp (ms) when folder was last updated */
  updated_at: number;
}

/**
 * List all folders with preview information.
 * @returns Array of folder info sorted by last updated
 */
export async function listFolders(): Promise<FolderInfo[]> {
  return invoke<FolderInfo[]>('list_folders');
}

/**
 * Create a new folder.
 * @param name - Display name for the folder
 * @param parentId - Optional parent folder ID
 * @param details - Optional description, icon, and color metadata
 * @returns The created folder
 */
export async function createFolder(
  name: string,
  parentId?: string | null,
  details?: FolderDetails
): Promise<Folder> {
  return invoke<Folder>('create_folder', { name, parentId, details });
}

/**
 * Move a folder under another folder, or to the dashboard root.
 * @param folderId - ID of the folder to move
 * @param parentId - ID of the destination parent, or null for the dashboard root
 */
export async function moveFolder(folderId: string, parentId: string | null): Promise<void> {
  return invoke('move_folder', { folderId, parentId });
}

/**
 * Rename an existing folder.
 * @param folderId - ID of the folder to rename
 * @param name - New display name
 * @param details - Optional metadata updates; explicit null values clear fields
 */
export async function renameFolder(
  folderId: string,
  name?: string,
  details?: FolderDetails
): Promise<void> {
  return invoke('rename_folder', { folderId, name, details });
}

/**
 * Delete a folder. Projects in the folder become unfiled.
 * @param folderId - ID of the folder to delete
 */
export async function deleteFolder(folderId: string): Promise<void> {
  return invoke('delete_folder', { folderId });
}

/**
 * Move a project to a folder, or remove from all folders.
 * @param projectPath - Absolute path to the project
 * @param folderId - ID of the target folder, or null to unfile
 */
export async function moveProjectToFolder(
  projectPath: string,
  folderId: string | null
): Promise<void> {
  return invoke('move_project_to_folder', { projectPath, folderId });
}

/**
 * Get all project paths that are in folders.
 * Used to filter unfiled projects on the dashboard.
 * @returns Array of project paths that are filed in folders
 */
export async function getFiledProjectPaths(): Promise<string[]> {
  return invoke<string[]>('get_filed_project_paths');
}

/**
 * Get all project paths in a specific folder.
 * @param folderId - ID of the folder
 * @returns Array of project paths
 */
export async function getFolderProjects(folderId: string): Promise<string[]> {
  return invoke<string[]>('get_folder_projects', { folderId });
}

/**
 * Get folder details by ID.
 * @param folderId - ID of the folder
 * @returns Folder details or null if not found
 */
export async function getFolder(folderId: string): Promise<Folder | null> {
  return invoke<Folder | null>('get_folder', { folderId });
}
