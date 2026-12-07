import type { ReactNode } from 'react';
import {
  DecorationNoneIcon,
  EditFieldIcon,
  ElementAsideIcon,
  ElementBodyIcon,
  ElementButtonIcon,
  ElementCircleIcon,
  ElementCodeBlockIcon,
  ElementDetailsIcon,
  ElementDivIcon,
  ElementFooterIcon,
  ElementHeading1Icon,
  ElementHeading2Icon,
  ElementHeading3Icon,
  ElementHeading4Icon,
  ElementHeading5Icon,
  ElementHeading6Icon,
  ElementHeadIcon,
  ElementKbdIcon,
  ElementLinkIcon,
  ElementListIcon,
  ElementListItemIcon,
  ElementMainIcon,
  ElementNavIcon,
  ElementParagraphIcon,
  ElementPathIcon,
  ElementPreIcon,
  ElementSectionIcon,
  ElementSourceIcon,
  ElementSummaryIcon,
  ElementSvgIcon,
  ElementToolbarIcon,
  ElementUnknownIcon,
  ElementVideoIcon,
  ImageIcon,
  ItalicsOnIcon,
} from '@/components/icons';
import type { ElementKind } from '../../lib/edit-structure';

/** The canonical icons for the kinds offered by the Insert Element menu. */
export const ELEMENT_ICONS: Partial<Record<ElementKind, ReactNode>> = {
  div: <ElementDivIcon />,
  section: <ElementSectionIcon />,
  article: <ElementSectionIcon />,
  figure: <ImageIcon />,
  blockquote: <ElementParagraphIcon />,
  hr: <ElementSectionIcon />,
  h1: <ElementHeading1Icon />,
  h2: <ElementHeading2Icon />,
  h3: <ElementHeading3Icon />,
  h4: <ElementHeading4Icon />,
  h5: <ElementHeading5Icon />,
  h6: <ElementHeading6Icon />,
  p: <ElementParagraphIcon />,
  a: <ElementLinkIcon />,
  button: <ElementButtonIcon />,
  img: <ImageIcon />,
  ul: <ElementListIcon />,
  ol: <ElementListIcon />,
  span: <DecorationNoneIcon />,
  aside: <ElementAsideIcon />,
  circle: <ElementCircleIcon />,
  code: <ElementCodeBlockIcon />,
  details: <ElementDetailsIcon />,
  footer: <ElementFooterIcon />,
  header: <ElementHeadIcon />,
  i: <ItalicsOnIcon />,
  input: <EditFieldIcon />,
  textarea: <EditFieldIcon />,
  select: <ElementDetailsIcon />,
  kbd: <ElementKbdIcon />,
  li: <ElementListItemIcon />,
  main: <ElementMainIcon />,
  nav: <ElementNavIcon />,
  path: <ElementPathIcon />,
  pre: <ElementPreIcon />,
  source: <ElementSourceIcon />,
  summary: <ElementSummaryIcon />,
  svg: <ElementSvgIcon />,
  video: <ElementVideoIcon />,
  'astro-conditional': <ElementDetailsIcon />,
  'astro-loop': <ElementListIcon />,
  'astro-expression': <ElementCodeBlockIcon />,
  'astro-fragment': <ElementDivIcon />,
};

const ELEMENT_TAG_ICONS: Record<string, ReactNode> = {
  ...ELEMENT_ICONS,
  body: <ElementBodyIcon />,
  'next-route-announcer': <ElementToolbarIcon />,
  unknown: <ElementUnknownIcon />,
};

/** Return the icon for a rendered tag when it has a specific mapping. */
export function getElementIcon(tag: string): ReactNode | undefined {
  const normalizedTag = tag.toLowerCase();
  return (
    ELEMENT_TAG_ICONS[normalizedTag] ??
    (normalizedTag.includes('toolbar') ? <ElementToolbarIcon /> : undefined)
  );
}
