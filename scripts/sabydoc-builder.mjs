/**
 * Генератор документов Saby Docs (.sabydoc) для отчётов WorkAnalytics.
 *
 * Формат повторяет структуру .sabydoc: zip-архив с content.json и index.site,
 * где контент страницы — дерево конструктора SabyDocConstructor:
 *   frame → DocsEditor/documentLayout:View → documentHeader + textLayout с
 *   абзацами (paragraph/paragraph2/paragraph3), заголовками Header1..Header5,
 *   formattedText (bold/italic/underline/line-through/color/backgroundColor/href),
 *   списками (маркированный/нумерованный/чекбоксы), таблицами, blockquote,
 *   infoblock, spoiler (сворачиваемый блок «под кат»), columnsLayout,
 *   разделителями и codeBlock.
 */
import crypto from 'node:crypto';
import JSZip from 'jszip';

export const uid = () => crypto.randomUUID();

const ELEMENT_META_TYPES = {
  'Controls-Input/actionButton:Button': { attributes: { image: { type: 'resource' } } },
  'FrameControls/columnsLayout:View': {
    attributes: {
      'background.image.resource': { type: 'resource' },
      'background.layers.image.original': { type: 'resource' },
    },
  },
  'ModuleEditor/image:Icon': { attributes: { value: { type: 'resource' } } },
  'ModuleEditor/image:View': { attributes: { value: { type: 'resource' } } },
  'ModuleEditor/table:View': { relatedObjects: ['object'] },
  'ModuleEditor/textLayout:View': {
    attachedAttributes: { indent: { type: 'attachedAttribute' } },
    attributes: {
      'background.image.resource': { type: 'resource' },
      'background.layers.image.original': { type: 'resource' },
    },
    relatedObjects: ['object'],
  },
};

export const run = (text, opts = {}) => ({ text: String(text ?? ''), ...opts });

function formatObjectOf(opts) {
  const format = {};
  if (opts.bold) format.font = { ...(format.font || {}), weight: 'bold' };
  if (opts.italic) format.font = { ...(format.font || {}), style: 'italic' };
  const decoration = [];
  if (opts.underline) decoration.push('underline');
  if (opts.strike) decoration.push('line-through');
  if (decoration.length) format.decoration = { line: decoration };
  if (opts.color) format.color = opts.color;
  if (opts.bg) format.backgroundColor = opts.bg;
  if (opts.href) format.href = opts.href;
  return format;
}

export function formattedText(runs) {
  const list = (Array.isArray(runs) ? runs : [runs])
    .map((r) => (typeof r === 'string' ? run(r) : r))
    .filter((r) => r && String(r.text ?? '').length > 0);
  const nodes = [];
  for (const r of list) {
    const text = String(r.text ?? '');
    if (!text) continue;
    const format = formatObjectOf(r);
    nodes.push([
      'ModuleEditor/formattedText:View',
      {
        formats: [[0, text.length, format]],
        id: uid(),
      },
      text,
    ]);
  }
  if (!nodes.length) {
    nodes.push([
      'ModuleEditor/formattedText:View',
      {
        formats: [[0, 0, {}]],
        children: '',
        id: uid(),
      },
    ]);
  }
  return nodes;
}

function textRuns(value) {
  if (Array.isArray(value)) return value;
  return [run(value)];
}

export function P(runs, opts = {}) {
  const props = { id: uid() };
  if (opts.align) props.align = opts.align;
  if (opts.indent != null) props.indent = opts.indent;
  props.textStyle = opts.textStyle || 'default';
  const type = opts.type || 'ModuleEditor/paragraph:View';
  return [type, props, ...formattedText(textRuns(runs))];
}

export function P2(runs, opts = {}) {
  return P(runs, { ...opts, type: 'ModuleEditor/paragraph2:View', textStyle: opts.textStyle || 'text2' });
}

export function P3(runs, opts = {}) {
  return P(runs, { ...opts, type: 'ModuleEditor/paragraph3:View', textStyle: opts.textStyle || 'text3' });
}

export function H(level, runs, opts = {}) {
  const lvl = Math.max(1, Math.min(5, Number(level) || 1));
  return [
    `ModuleEditor/baseWidgets:Header${lvl}`,
    { id: uid(), size: lvl, textStyle: opts.textStyle || 'default' },
    ...formattedText(textRuns(runs)),
  ];
}

export function spacer() {
  return P([run('')]);
}

export function separator() {
  return ['SiteEditorWidgets/separator:View', { id: uid() }];
}

export function codeBlock(value) {
  return ['ModuleEditor/codeBlock:View', { id: uid(), value: String(value ?? '') }];
}

export function blockquote(blocks, opts = {}) {
  return ['ModuleEditor/blockquote:View', { id: uid(), ...opts }, ...blocks];
}

export function infoblock(blocks, opts = {}) {
  return ['ModuleEditor/infoblock:View', { id: uid(), ...opts }, ...blocks];
}

export function spoiler(blocks, opts = {}) {
  return ['ModuleEditor/spoiler:View', { id: uid(), ...opts }, ...blocks];
}

export function bulletList(items) {
  return listView('bulletWhiteBulletSquare', items);
}

export function numberList(items, startIndex = 1) {
  return listView('numbers', items, { startIndex });
}

export function checkboxList(items) {
  return listView('checkboxes', items);
}

function listView(markerConfigId, items, extra = {}) {
  const props = { id: uid(), markerConfigId, ...extra };
  const nodes = (items || []).map((item) => {
    const entry = (item && typeof item === 'object' && !Array.isArray(item) && 'runs' in item)
      ? item
      : { runs: textRuns(item) };
    const itemProps = { id: uid() };
    if (markerConfigId === 'checkboxes' && entry.checked) itemProps.checked = true;
    return [
      'ModuleEditor/list:Item',
      itemProps,
      [
        'ModuleEditor/list:ListItemContent',
        { id: uid(), textStyle: 'default' },
        ...formattedText(entry.runs),
      ],
    ];
  });
  return ['ModuleEditor/list:View', props, ...nodes];
}

/**
 * Таблица SabyDoc. rows — массив строк, ячейка: строка | массив runs |
 * { runs, align, bold, color, bg }.
 */
export function table(rows, opts = {}) {
  const columnsCount = Math.max(1, ...rows.map((r) => r.length));
  const columnsConfigs = opts.columns
    ? opts.columns.map((c) => ({ width: c }))
    : Array.from({ length: columnsCount }, () => ({ width: 'auto' }));
  const headerRows = Number(opts.headerRows) || 0;
  const rowNodes = rows.map((row, rIdx) => {
    const isHeader = rIdx < headerRows;
    const cells = [];
    for (let c = 0; c < columnsCount; c += 1) {
      const raw = row[c];
      let cellOpts;
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && !('text' in raw)) {
        cellOpts = raw;
      } else {
        cellOpts = { runs: textRuns(raw ?? '') };
      }
      const runs = textRuns(cellOpts.runs ?? '').map((r) => {
        const rr = typeof r === 'string' ? run(r) : { ...r };
        if (isHeader) rr.bold = true;
        if (cellOpts.bold) rr.bold = true;
        if (cellOpts.color && !rr.color) rr.color = cellOpts.color;
        if (cellOpts.bg && !rr.bg) rr.bg = cellOpts.bg;
        return rr;
      });
      cells.push([
        'ModuleEditor/table:Cell',
        { id: uid() },
        P(runs, { align: cellOpts.align || (c > 0 && opts.numericFrom && c >= opts.numericFrom ? 'right' : undefined) }),
      ]);
    }
    return ['ModuleEditor/table:Row', { id: uid() }, ...cells];
  });
  return [
    'ModuleEditor/table:View',
    {
      id: uid(),
      columnsConfigs,
      stickyColumn: false,
      stickyHeader: Boolean(opts.stickyHeader),
    },
    ...rowNodes,
  ];
}

export function columnsLayout(columns, opts = {}) {
  const list = (columns || []).filter(Array.isArray);
  const gap = Number(opts.gap) || 12;
  const widthValue = Number(opts.proportion) || 60;
  const textLayouts = list.map((colBlocks) => [
    'ModuleEditor/textLayout:View',
    { id: uid() },
    ...(Array.isArray(colBlocks) ? colBlocks : [colBlocks]),
  ]);
  return [
    'FrameControls/columnsLayout:View',
    {
      id: uid(),
      gap: { type: 'static', value: gap },
      itemsWidth: list.map(() => ({ type: 'proportion', value: widthValue })),
    },
    ...textLayouts,
  ];
}

/* ------------------------------------------------------------------ */
/*  Сборка .sabydoc                                                    */
/* ------------------------------------------------------------------ */

const HEADER_TYPES = {
  1: 'ModuleEditor/baseWidgets:Header1',
  2: 'ModuleEditor/baseWidgets:Header2',
  3: 'ModuleEditor/baseWidgets:Header3',
  4: 'ModuleEditor/baseWidgets:Header4',
  5: 'ModuleEditor/baseWidgets:Header5',
};

function collectToc(node, out) {
  if (!Array.isArray(node)) return;
  const [type, props, ...children] = node;
  if (Object.values(HEADER_TYPES).includes(type)) {
    const text = children
      .filter(Array.isArray)
      .map((ch) => ch.slice(2).filter((x) => typeof x === 'string').join(''))
      .join('');
    out.push({
      id: `toc_${props.id}`,
      text,
      level: Number(props.size) || 2,
      isHeader: true,
      isParent: false,
      hasChild: false,
      parentId: null,
    });
  }
  for (const ch of children) {
    if (Array.isArray(ch)) collectToc(ch, out);
  }
}

export function buildIndexSite({ title, pageName = null, blocks = [] }) {
  const pageId = uid();
  const toc = [];
  for (const block of blocks) collectToc(block, toc);
  const content = [
    'frame',
    { elementMetaTypes: ELEMENT_META_TYPES, resources: {} },
    [
      'DocsEditor/documentLayout:View',
      { id: uid() },
      ['DocsEditor/documentHeader:View', { draggable: false, id: uid() }, String(title || 'Отчёт')],
      ['ModuleEditor/textLayout:View', { id: uid(), removable: false, selectable: false }, ...blocks],
    ],
  ];
  const site = {
    propertyValues: { tableOfContents: toc },
    pages: [
      {
        id: pageId,
        originId: null,
        name: pageName || title || 'Отчёт',
        content,
        order: 0,
        visibility: null,
        constructorId: 'SabyDocConstructor',
        SEO: [],
        anonymous: true,
        url: null,
        roles: null,
      },
    ],
    paletteId: null,
    themeId: null,
    fontThemeId: null,
    widgetThemeId: null,
    conditions: null,
    themeData: null,
    fontThemeData: null,
    widgetThemeData: null,
  };
  const contentJson = {
    view: {
      siteId: pageId,
      revisionId: null,
      originId: pageId,
      constructorId: 'SabyDocConstructor',
      resourcesFolderId: null,
    },
    contextTypeProperties: null,
    dataContext: '{"f":0,"d":[],"s":[],"_type":"record"}',
    version: 1,
  };
  return { site, contentJson };
}

export async function buildSabydocBuffer({ title, pageName = null, blocks = [] }) {
  const { site, contentJson } = buildIndexSite({ title, pageName, blocks });
  const zip = new JSZip();
  zip.file('content.json', JSON.stringify(contentJson));
  zip.file('index.site', JSON.stringify(site));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}
