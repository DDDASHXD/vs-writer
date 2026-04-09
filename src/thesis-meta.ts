import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

/** Normalized thesis metadata (from `project/_frontmatter.md` + defaults). */
export type ThesisMeta = {
  title: string;
  subtitle: string;
  author: string[];
  date: string;
  keywords: string[];
  toc: boolean;
  tocDepth: number;
  tocOwnPage: boolean;
  tocTitle: string;
  referencesTitle: string;
  numberSections: boolean;
  headerLeft: string;
  headerCenter: string;
  headerRight: string;
  /** `undefined` = default `\\today`; `""` = empty */
  footerLeft?: string;
  footerCenter: string;
  /** `undefined` = default “Page \\thepage”; `""` = empty */
  footerRight?: string;
  /** When false, PDF/HTML omit the formatted title block (`\\maketitle` / HTML header). Default true. */
  titlePage: boolean;
};

const DEFAULT_META: ThesisMeta = {
  title: '',
  subtitle: '',
  author: [],
  date: '',
  keywords: [],
  toc: true,
  tocDepth: 3,
  tocOwnPage: false,
  tocTitle: 'Table of Contents',
  referencesTitle: 'References',
  numberSections: true,
  headerLeft: '',
  headerCenter: '',
  headerRight: '',
  footerCenter: '',
  titlePage: true,
};

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function strOpt(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (v === null) return '';
  return typeof v === 'string' ? v : String(v);
}

function bool(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === 'yes') return true;
  if (v === 'false' || v === 'no') return false;
  return fallback;
}

function num(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number.parseInt(v, 10);
  return fallback;
}

function strArray(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (typeof v === 'string') return [v];
  return [];
}

function authorArray(v: unknown): string[] {
  return strArray(v);
}

/** Escape plain text for use inside LaTeX `\\fancyhead` / `\\fancyfoot` arguments. */
export function escapeLatex(text: string): string {
  let out = '';
  for (const c of text) {
    switch (c) {
      case '\\':
        out += '\\textbackslash{}';
        break;
      case '{':
        out += '\\{';
        break;
      case '}':
        out += '\\}';
        break;
      case '$':
        out += '\\$';
        break;
      case '&':
        out += '\\&';
        break;
      case '#':
        out += '\\#';
        break;
      case '^':
        out += '\\textasciicircum{}';
        break;
      case '_':
        out += '\\_';
        break;
      case '%':
        out += '\\%';
        break;
      case '~':
        out += '\\textasciitilde{}';
        break;
      default:
        out += c;
    }
  }
  return out;
}

function headCell(kind: 'L' | 'C' | 'R', raw: string): string {
  if (!raw) return `\\fancyhead[${kind}]{}`;
  if (kind === 'C') {
    return `\\fancyhead[${kind}]{\\footnotesize\\parbox[c]{0.38\\textwidth}{\\centering ${escapeLatex(raw)}}}`;
  }
  return `\\fancyhead[${kind}]{\\footnotesize ${escapeLatex(raw)}}`;
}

function footCell(kind: 'L' | 'C' | 'R', inner: string): string {
  return `\\fancyfoot[${kind}]{${inner}}`;
}

function footerLeftLine(meta: ThesisMeta): string {
  if (meta.footerLeft === undefined) return footCell('L', '\\footnotesize \\today');
  if (meta.footerLeft === '') return footCell('L', '');
  return footCell('L', `\\footnotesize ${escapeLatex(meta.footerLeft)}`);
}

function footerCenterLine(meta: ThesisMeta): string {
  if (!meta.footerCenter) return footCell('C', '');
  return footCell('C', `\\footnotesize ${escapeLatex(meta.footerCenter)}`);
}

function footerRightLine(meta: ThesisMeta): string {
  if (meta.footerRight === undefined)
    return footCell('R', '\\footnotesize Page \\thepage');
  if (meta.footerRight === '') return footCell('R', '');
  return footCell('R', `\\footnotesize ${escapeLatex(meta.footerRight)}`);
}

/** `fancyhf`, heads, footers, rules (for `\\pagestyle{fancy}` and `\\fancypagestyle{plain}`). */
function innerFancy(meta: ThesisMeta, indent: string): string {
  return [
    `${indent}\\fancyhf{}`,
    `${indent}${headCell('L', meta.headerLeft)}`,
    `${indent}${headCell('C', meta.headerCenter)}`,
    `${indent}${headCell('R', meta.headerRight)}`,
    `${indent}${footerLeftLine(meta)}`,
    `${indent}${footerCenterLine(meta)}`,
    `${indent}${footerRightLine(meta)}`,
    `${indent}\\renewcommand{\\headrulewidth}{0.4pt}`,
    `${indent}\\renewcommand{\\footrulewidth}{0pt}`,
  ].join('\n');
}

function fancyHeadersBlock(meta: ThesisMeta): string {
  return [
    '\\pagestyle{fancy}',
    innerFancy(meta, ''),
    '\\fancypagestyle{plain}{%',
    innerFancy(meta, '  '),
    '}',
  ].join('\n');
}

export function parseFrontmatterYaml(filePath: string): Record<string, unknown> {
  const raw = readFileSync(filePath, 'utf-8').replace(/\r\n/g, '\n');
  const m = raw.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!m) {
    throw new Error(`Expected YAML front matter (--- ... ---) in ${filePath}`);
  }
  const doc = parseYaml(m[1]);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`Invalid YAML document in ${filePath}`);
  }
  return doc as Record<string, unknown>;
}

export function normalizeConfig(raw: Record<string, unknown>): ThesisMeta {
  const o = { ...DEFAULT_META };
  if (str(raw.title)) o.title = str(raw.title);
  if (str(raw.subtitle)) o.subtitle = str(raw.subtitle);
  if (authorArray(raw.author).length) o.author = authorArray(raw.author);
  if (str(raw.date)) o.date = str(raw.date);
  if (strArray(raw.keywords).length) o.keywords = strArray(raw.keywords);

  if (raw.toc !== undefined) o.toc = bool(raw.toc, DEFAULT_META.toc);
  if (raw['toc-depth'] !== undefined)
    o.tocDepth = num(raw['toc-depth'], DEFAULT_META.tocDepth);
  if (raw['toc-own-page'] !== undefined) {
    o.tocOwnPage = bool(raw['toc-own-page'], DEFAULT_META.tocOwnPage);
  }
  if (str(raw['toc-title'])) o.tocTitle = str(raw['toc-title']);

  if (str(raw['references-title'])) o.referencesTitle = str(raw['references-title']);

  if (raw['number-sections'] !== undefined) {
    o.numberSections = bool(raw['number-sections'], DEFAULT_META.numberSections);
  }

  if (str(raw['header-left'])) o.headerLeft = str(raw['header-left']);
  if (str(raw['header-center'])) o.headerCenter = str(raw['header-center']);
  if (str(raw['header-right'])) o.headerRight = str(raw['header-right']);

  if ('footer-left' in raw) o.footerLeft = strOpt(raw['footer-left']);
  if (str(raw['footer-center'])) o.footerCenter = str(raw['footer-center']);
  if ('footer-right' in raw) o.footerRight = strOpt(raw['footer-right']);

  if (raw['title-page'] !== undefined) {
    o.titlePage = bool(raw['title-page'], DEFAULT_META.titlePage);
  }

  return o;
}

/** Resolve bibliography paths; empty array means no citeproc. */
export function resolveBibliographyPaths(
  raw: Record<string, unknown>,
  projectRoot: string
): string[] {
  const b = raw.bibliography;
  if (b === false) return [];
  if (Array.isArray(b) && b.length === 0) return [];
  const defaultBib = join(projectRoot, 'bach.bib');
  if (b === undefined || b === null) {
    return existsSync(defaultBib) ? [defaultBib] : [];
  }
  if (!Array.isArray(b)) return existsSync(defaultBib) ? [defaultBib] : [];
  const out: string[] = [];
  for (const item of b) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const p = isAbsolute(item) ? item : join(projectRoot, item);
    out.push(p);
  }
  return out;
}

/**
 * Optional cover PDF for `pdfunite` (path in YAML is relative to `project/`, or absolute).
 * Omitted / empty / false means no cover merge (Pandoc writes `dist/output.pdf` directly unless `pdfunite` merges a cover).
 */
export function resolveCoverPdfPath(
  raw: Record<string, unknown>,
  projectRoot: string
): string | null {
  const c = raw.coverpage;
  if (c === undefined || c === null || c === false) return null;
  const s = typeof c === 'string' ? c.trim() : String(c).trim();
  if (!s) return null;
  return isAbsolute(s) ? s : join(projectRoot, s);
}

/** Path to a custom Pandoc `.latex` template relative to the bundle folder, or absolute. */
export function resolveLatexTemplatePath(
  raw: Record<string, unknown>,
  projectRoot: string
): string | null {
  const t = raw['latex-template'];
  if (t === undefined || t === null || t === false) return null;
  const s = typeof t === 'string' ? t.trim() : String(t).trim();
  if (!s) return null;
  return isAbsolute(s) ? s : join(projectRoot, s);
}

const MERGED_YAML_BLOCKED = new Set([
  'coverpage',
  'bibliography',
  'latex-template',
  'header-includes',
  'fonts-include',
]);

/** Keys written from `normalizeConfig` / `ThesisMeta` (raw cannot override these). */
const MERGED_YAML_FROM_META = new Set([
  'title',
  'subtitle',
  'author',
  'date',
  'title-page',
  'toc',
  'toc-depth',
  'toc-own-page',
  'toc-title',
  'reference-section-title',
  'number-sections',
  'keywords',
]);

export type MergedYamlOptions = {
  /** Forward-slash path from repo root for `\\input` in custom templates, e.g. `dist/cv/_pandoc-fonts.tex`. */
  fontsIncludeRel?: string;
};

/** YAML block for the merged document (no LaTeX `header-includes`; citeproc paths are passed via CLI). */
export function mergedYamlDocument(
  meta: ThesisMeta,
  raw: Record<string, unknown>,
  options?: MergedYamlOptions
): string {
  const doc: Record<string, unknown> = {
    title: meta.title,
    subtitle: meta.subtitle,
    author: meta.author,
    date: meta.date,
    'title-page': meta.titlePage,
    toc: meta.toc,
    'toc-depth': meta.tocDepth,
    'toc-own-page': meta.tocOwnPage,
    'toc-title': meta.tocTitle,
    'reference-section-title': meta.referencesTitle,
    'number-sections': meta.numberSections,
  };
  if (meta.keywords.length) doc.keywords = meta.keywords;
  if (raw.lang) doc.lang = raw.lang;
  if (raw.abstract) doc.abstract = raw.abstract;

  for (const [k, v] of Object.entries(raw)) {
    if (MERGED_YAML_BLOCKED.has(k)) continue;
    if (MERGED_YAML_FROM_META.has(k)) continue;
    if (k in doc) continue;
    doc[k] = v;
  }

  if (options?.fontsIncludeRel) {
    doc['fonts-include'] = options.fontsIncludeRel.replace(/\\/g, '/');
  }

  return stringifyYaml(doc, { lineWidth: 0 }).trimEnd();
}

export function writeBuildLatexIncludes(
  meta: ThesisMeta,
  distDir: string,
  srcDir: string,
  fontsRelToRoot: string
): void {
  const latexStyle = join(srcDir, 'latex-style.tex').replace(/\\/g, '/');
  const fonts = fontsRelToRoot.replace(/\\/g, '/');
  const fancy = [
    '% Auto-generated by src/build.ts - do not edit',
    '\\usepackage{fancyhdr}',
    '\\setlength{\\headheight}{16pt}',
    fancyHeadersBlock(meta),
    '',
  ].join('\n');

  const body = [
    '% Auto-generated by src/build.ts - do not edit',
    '\\usepackage{tikz}',
    '\\usepackage{graphicx}',
    '\\usepackage{pdfpages}',
    `\\input{${fonts}}`,
    fancy,
    `\\input{${latexStyle}}`,
    '',
  ].join('\n');

  writeFileSync(join(distDir, '_pandoc-build-includes.tex'), body, 'utf-8');
}
