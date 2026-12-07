/**
 * Structural element editing — insert / duplicate / delete / paste elements on the
 * canvas, committed straight to source. Backend: `insert_element` /
 * `duplicate_element` / `paste_element` / `delete_element` in
 * `src-tauri/src/commands/edit_structure.rs`.
 */

import { invoke } from '@tauri-apps/api/core';
import type { ElementSignature } from './edit';

/** Where a new element lands relative to the selected anchor. */
export type InsertPosition = 'before' | 'after' | 'inside';

export interface MovedElement {
  file: string;
  line: number;
  className: string;
  tagName: string;
}

/** Exact source span used to keep a drag reorder tied to one authored node. */
export interface ExactSourceTarget {
  file: string;
  start: number;
  end: number;
  expectedHash: string;
  expectedHtml: string;
}

const HTML_ELEMENT_TAGS = [
  'a',
  'abbr',
  'address',
  'area',
  'article',
  'aside',
  'audio',
  'b',
  'base',
  'bdi',
  'bdo',
  'blockquote',
  'body',
  'br',
  'button',
  'canvas',
  'caption',
  'cite',
  'code',
  'col',
  'colgroup',
  'data',
  'datalist',
  'dd',
  'del',
  'details',
  'dfn',
  'dialog',
  'div',
  'dl',
  'dt',
  'em',
  'embed',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hgroup',
  'hr',
  'html',
  'i',
  'iframe',
  'img',
  'input',
  'ins',
  'kbd',
  'label',
  'legend',
  'li',
  'link',
  'main',
  'map',
  'mark',
  'menu',
  'meta',
  'meter',
  'nav',
  'noscript',
  'object',
  'ol',
  'optgroup',
  'option',
  'output',
  'p',
  'picture',
  'pre',
  'progress',
  'q',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'script',
  'search',
  'section',
  'select',
  'small',
  'source',
  'span',
  'strong',
  'style',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'template',
  'textarea',
  'tfoot',
  'th',
  'thead',
  'time',
  'title',
  'tr',
  'track',
  'u',
  'ul',
  'var',
  'video',
  'wbr',
  'svg',
] as const;

export type ElementKind =
  | (typeof HTML_ELEMENT_TAGS)[number]
  | 'circle'
  | 'path'
  | 'astro-conditional'
  | 'astro-loop'
  | 'astro-expression'
  | 'astro-fragment';

/** The committed element, echoed back for the post-reload reselect. */
export interface InsertedElement {
  file: string;
  line: number;
  /** The new element's full class attribute value — the reselect signature's key. */
  className: string;
  tagName: string;
  /** False for valid document elements that have no canvas box to select. */
  reselectable: boolean;
}

/**
 * The insert palette — mirrors the template table in `edit_structure.rs`.
 * `text` is each template's placeholder text: it goes into the reselect
 * signature so `findBySignature` scores the freshly-rendered element.
 */
export const ELEMENT_KINDS: { kind: ElementKind; label: string; text: string }[] = [
  { kind: 'div', label: 'Div', text: '' },
  { kind: 'section', label: 'Section', text: '' },
  { kind: 'article', label: 'Article', text: '' },
  { kind: 'figure', label: 'Figure', text: 'Figure caption' },
  { kind: 'h1', label: 'Heading 1', text: 'Heading' },
  { kind: 'h2', label: 'Heading 2', text: 'Heading' },
  { kind: 'h3', label: 'Heading 3', text: 'Heading' },
  { kind: 'h4', label: 'Heading 4', text: 'Heading' },
  { kind: 'h5', label: 'Heading 5', text: 'Heading' },
  { kind: 'h6', label: 'Heading 6', text: 'Heading' },
  { kind: 'p', label: 'Paragraph', text: 'Write something here.' },
  { kind: 'a', label: 'Link', text: 'Link' },
  { kind: 'button', label: 'Button', text: 'Button' },
  { kind: 'img', label: 'Image', text: '' },
  { kind: 'ul', label: 'List', text: 'List item' },
  { kind: 'ol', label: 'Ordered list', text: 'List item' },
  { kind: 'span', label: 'Text span', text: 'Text' },
  { kind: 'blockquote', label: 'Blockquote', text: 'Quote' },
  { kind: 'hr', label: 'Divider', text: '' },
  { kind: 'aside', label: 'Aside', text: '' },
  { kind: 'circle', label: 'SVG circle', text: '' },
  { kind: 'code', label: 'Code', text: 'Code' },
  { kind: 'details', label: 'Details', text: 'Details' },
  { kind: 'footer', label: 'Footer', text: '' },
  { kind: 'header', label: 'Header', text: '' },
  { kind: 'i', label: 'Italic text', text: 'Italic text' },
  { kind: 'input', label: 'Text input', text: '' },
  { kind: 'textarea', label: 'Textarea', text: '' },
  { kind: 'select', label: 'Select', text: 'Choose an option' },
  { kind: 'kbd', label: 'Keyboard input', text: 'Key' },
  { kind: 'li', label: 'List item', text: 'List item' },
  { kind: 'main', label: 'Main', text: '' },
  { kind: 'nav', label: 'Navigation', text: '' },
  { kind: 'path', label: 'SVG path', text: '' },
  { kind: 'pre', label: 'Preformatted text', text: 'Code' },
  { kind: 'source', label: 'Source', text: '' },
  { kind: 'summary', label: 'Summary', text: 'Details' },
  { kind: 'svg', label: 'SVG', text: '' },
  { kind: 'video', label: 'Video', text: '' },
];
const EXISTING_HTML_KIND_SET = new Set(ELEMENT_KINDS.map(({ kind }) => kind));
const ELEMENT_LABEL_OVERRIDES: Partial<Record<ElementKind, string>> = {
  abbr: 'Abbreviation',
  area: 'Map area',
  b: 'Bold',
  bdi: 'Bidirectional isolation',
  bdo: 'Bidirectional override',
  br: 'Line break',
  col: 'Column',
  colgroup: 'Column group',
  dd: 'Description details',
  del: 'Deleted text',
  dt: 'Description term',
  em: 'Emphasis',
  figcaption: 'Figure caption',
  hgroup: 'Heading group',
  ins: 'Inserted text',
  optgroup: 'Option group',
  rp: 'Ruby parentheses',
  rt: 'Ruby text',
  s: 'Strikethrough',
  samp: 'Sample output',
  wbr: 'Word break opportunity',
};
const ELEMENT_TEXT_OVERRIDES: Partial<Record<ElementKind, string>> = {
  abbr: 'HTML',
  address: 'Contact information',
  b: 'Bold text',
  bdi: 'User text',
  bdo: 'Text',
  cite: 'Citation',
  data: 'Item',
  dd: 'Description',
  del: 'Deleted text',
  dfn: 'Term',
  dt: 'Term',
  em: 'Emphasized text',
  figcaption: 'Figure caption',
  hgroup: 'Heading',
  ins: 'Inserted text',
  mark: 'Highlighted text',
  q: 'Quote',
  rp: '(',
  rt: 'Pronunciation',
  ruby: '漢',
  s: 'Strikethrough text',
  samp: 'Output',
  small: 'Fine print',
  strong: 'Important text',
  sub: '2',
  sup: '2',
  time: 'Date',
  u: 'Underlined text',
  var: 'variable',
};
function titleCaseElementName(tag: string): string {
  return tag
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(
      /(^|[- ])([a-z])/g,
      (_, prefix: string, letter: string) => prefix + letter.toUpperCase()
    );
}
const ADDITIONAL_HTML_KINDS = HTML_ELEMENT_TAGS.filter(
  (kind) => !EXISTING_HTML_KIND_SET.has(kind)
).map((kind) => ({
  kind,
  label: ELEMENT_LABEL_OVERRIDES[kind] ?? titleCaseElementName(kind),
  text: ELEMENT_TEXT_OVERRIDES[kind] ?? '',
}));
const ADDITIONAL_HTML_KIND_SET = new Set<string>(ADDITIONAL_HTML_KINDS.map(({ kind }) => kind));
ELEMENT_KINDS.push(...ADDITIONAL_HTML_KINDS);

/** The compact insert menu keeps its original core set while AddPanel exposes the full HTML catalog. */
export const QUICK_INSERT_ELEMENT_KINDS = ELEMENT_KINDS.filter(
  ({ kind }) => !ADDITIONAL_HTML_KIND_SET.has(kind)
);

/** Astro template constructs offered only in the Astro Add panel. */
export const ASTRO_ELEMENT_KINDS: { kind: ElementKind; label: string; text: string }[] = [
  { kind: 'astro-conditional', label: 'Condition', text: 'Content' },
  { kind: 'astro-loop', label: 'Loop', text: 'Item 1' },
  { kind: 'astro-expression', label: 'Expression', text: '2' },
  { kind: 'astro-fragment', label: 'Fragment', text: 'Content' },
];

/** Tags that can't contain children — mirrors `VOID_ELEMENTS` in `edit.rs`.
 *  Gates the "Inside" insert position in the UI. */
export const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Leaf SVG shapes are not HTML void elements, but new shapes should be their siblings. */
export const SVG_SHAPE_ELEMENTS = new Set(['circle', 'path']);

/** Tags that ARE the document — mirrors `STRUCTURAL_TAGS` in `edit_structure.rs`.
 *  Deleting, duplicating, or inserting beside one would break the page, so the
 *  backend refuses; the UI disables those actions rather than round-tripping to
 *  a refusal (issues #723/#740). */
export const STRUCTURAL_ELEMENTS = new Set(['html', 'head', 'body']);

/** Insert a new `elementKind` before/after/inside the selected element. */
export function insertElement(
  projectPath: string,
  signature: ElementSignature,
  position: InsertPosition,
  elementKind: ElementKind
): Promise<InsertedElement> {
  return invoke<InsertedElement>('insert_element', {
    projectPath,
    signature,
    position,
    elementKind,
  });
}

/** Validate the exact insertion placement without writing source or creating a class. */
export function validateInsertElement(
  projectPath: string,
  signature: ElementSignature,
  position: InsertPosition,
  elementKind: ElementKind
): Promise<void> {
  return invoke<void>('validate_insert_element', {
    projectPath,
    signature,
    position,
    elementKind,
  });
}

/** Duplicate the selected element right after itself. */
export function duplicateElement(
  projectPath: string,
  signature: ElementSignature
): Promise<InsertedElement> {
  return invoke<InsertedElement>('duplicate_element', { projectPath, signature });
}

/** Paste a captured element subtree inside the selected element. */
export function pasteElement(
  projectPath: string,
  signature: ElementSignature,
  html: string,
  sourceClassName: string
): Promise<InsertedElement> {
  return invoke<InsertedElement>('paste_element', {
    projectPath,
    signature,
    html,
    sourceClassName,
  });
}

/** Delete the selected element's markup, drift-guarded against `oldHtml`. */
export function deleteElement(
  projectPath: string,
  signature: ElementSignature,
  oldHtml: string
): Promise<void> {
  return invoke<void>('delete_element', { projectPath, signature, oldHtml });
}

/** Move a complete subtree with fresh source signatures and exact HTML guards. */
export function moveElement(
  projectPath: string,
  sourceSignature: ElementSignature,
  targetSignature: ElementSignature,
  sourceHtml: string,
  targetHtml: string,
  position: InsertPosition,
  sourceTarget?: ExactSourceTarget,
  targetTarget?: ExactSourceTarget
): Promise<MovedElement> {
  return invoke<MovedElement>('move_element', {
    projectPath,
    sourceSignature,
    targetSignature,
    sourceHtml,
    targetHtml,
    position,
    sourceTarget,
    targetTarget,
  });
}
