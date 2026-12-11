import { createContext, useContext, type ReactNode } from 'react';
import { useFileTree, type UseFileTreeResult } from '../../hooks/useFileTree';

const FileTreeContext = createContext<UseFileTreeResult | null>(null);

export function FileTreeProvider({
  projectPath,
  enabled = true,
  children,
}: {
  projectPath: string;
  enabled?: boolean;
  children: ReactNode;
}) {
  const state = useFileTree(projectPath, enabled);
  return <FileTreeContext.Provider value={state}>{children}</FileTreeContext.Provider>;
}

export function useSharedFileTree(): UseFileTreeResult {
  const state = useContext(FileTreeContext);
  if (!state) throw new Error('useSharedFileTree must be used within FileTreeProvider');
  return state;
}
