/** Breadcrumb path shown while navigating a nested dashboard folder. */

import { Fragment } from 'react';
import type { FolderInfo } from '../../lib/folders';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '../primitives/Breadcrumb';

interface FolderBreadcrumbProps {
  folderPath: FolderInfo[];
  onNavigate: (folderId: string | null) => void;
}

export function FolderBreadcrumb({ folderPath, onNavigate }: FolderBreadcrumbProps) {
  return (
    <Breadcrumb aria-label="Folder breadcrumb" className="folder-breadcrumb">
      <BreadcrumbList>
        <BreadcrumbItem>
          <BreadcrumbLink onClick={() => onNavigate(null)}>All Projects</BreadcrumbLink>
        </BreadcrumbItem>
        {folderPath.map((folder, index) => {
          const isCurrentFolder = index === folderPath.length - 1;

          return (
            <Fragment key={folder.id}>
              <BreadcrumbSeparator />
              <BreadcrumbItem>
                {isCurrentFolder ? (
                  <BreadcrumbPage aria-current="page">{folder.name}</BreadcrumbPage>
                ) : (
                  <BreadcrumbLink onClick={() => onNavigate(folder.id)}>
                    {folder.name}
                  </BreadcrumbLink>
                )}
              </BreadcrumbItem>
            </Fragment>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
}
