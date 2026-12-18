/** Shared icon and color choices for folder appearance controls. */

import {
  BranchIcon,
  CodeIcon,
  GlobeIcon,
  GridIcon,
  HomeIcon,
  ImageIcon,
  LayersIcon,
  PinIcon,
  SettingsIcon,
  TerminalIcon,
} from '@/components/icons';
import { ACCOUNT_COLORS } from '../../lib/accounts';

export const FOLDER_ICONS = {
  branch: BranchIcon,
  code: CodeIcon,
  globe: GlobeIcon,
  grid: GridIcon,
  home: HomeIcon,
  image: ImageIcon,
  layers: LayersIcon,
  pin: PinIcon,
  settings: SettingsIcon,
  terminal: TerminalIcon,
};

export const FOLDER_COLORS = {
  blue: ACCOUNT_COLORS[1],
  green: ACCOUNT_COLORS[2],
  amber: ACCOUNT_COLORS[3],
  red: ACCOUNT_COLORS[4],
  purple: ACCOUNT_COLORS[5],
  pink: ACCOUNT_COLORS[6],
  teal: ACCOUNT_COLORS[7],
  orange: ACCOUNT_COLORS[8],
  cyan: ACCOUNT_COLORS[9],
};
