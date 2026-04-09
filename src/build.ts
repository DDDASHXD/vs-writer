#!/usr/bin/env npx tsx
/**
 * Assembles `project/_frontmatter.md` + numbered chapter markdown, then:
 * - PDF (Pandoc → LaTeX): `dist/output.pdf`, optionally prepends a cover PDF (`coverpage` in front matter) via pdfunite
 * - Optional HTML + print.css for browser / WeasyPrint workflows
 *
 * LaTeX preamble (`\\usepackage`, fonts, headers/footers, `latex-style.tex`) is generated in `dist/`;
 * do not put `header-includes` in `_frontmatter.md`.
 *
 * Usage:
 *   pnpm build
 *   pnpm run build -- 1-hello-world.md 2-other.md   # only those chapters (front matter always included)
 *   pnpm exec tsx src/build.ts --html
 *   pnpm exec tsx src/build.ts --html-only
 *   pnpm exec tsx src/build.ts --no-merge-cover
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import {
  mergedYamlDocument,
  normalizeConfig,
  parseFrontmatterYaml,
  resolveBibliographyPaths,
  resolveCoverPdfPath,
  writeBuildLatexIncludes,
  type ThesisMeta,
} from './thesis-meta.js';

/** Walk up from cwd until `project/_frontmatter.md` exists (no import.meta; works from any cwd). */
function findRepoRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, 'project', '_frontmatter.md'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

const ROOT = findRepoRoot();
const SRC = join(ROOT, 'src');
const PROJECT = join(ROOT, 'project');
/** Build outputs (PDF, HTML, merged md, generated TeX snippets). */
const DIST = join(ROOT, 'dist');
const FRONTMATTER = join(PROJECT, '_frontmatter.md');
const CSL_PATH = join(SRC, 'csl', 'apa.csl');
const LUA_FILTER_PATH = join(SRC, 'pagebreak-before-refs.lua');
/** Extends Pandoc’s default `.latex` template with `toc-own-page` (see `src/pandoc-default.latex`). */
const PANDOC_LATEX_TEMPLATE = join(SRC, 'pandoc-default.latex');
const PRINT_CSS = join(SRC, 'print.css');

const MERGED_FILE = join(DIST, '_merged.md');
const PDF_OUT = join(DIST, 'output.pdf');
const HTML_OUT = join(DIST, 'thesis.html');
/** Paths relative to repo root for Pandoc when cwd is ROOT */
const HTML_OUT_REL = join('dist', 'thesis.html');

const args = process.argv.slice(2);

const KNOWN_FLAGS = new Set([
  '--help',
  '-h',
  '--html',
  '--html-only',
  '--no-merge-cover',
]);

const wantHelp = args.includes('--help') || args.includes('-h');
const wantHtml = args.includes('--html') || args.includes('--html-only');
const htmlOnly = args.includes('--html-only');
const noMergeCover = args.includes('--no-merge-cover');

/** Chapter filenames under project/ (N-*.md), in CLI order; empty = use all chapters. */
let chapterSelection: string[] = [];

for (const a of args) {
  if (KNOWN_FLAGS.has(a)) continue;
  if (a === '--') continue;
  if (a.startsWith('-')) {
    die(`Unknown option: ${a} (try --help)`, 1);
  }
  chapterSelection.push(a);
}

if (wantHelp) {
  console.log(`Usage: tsx src/build.ts [options] [chapter.md ...]

Builds dist/output.pdf from project markdown + bibliography.
project/_frontmatter.md is always prepended. With no chapter arguments, every
N-*.md file in project/ is included (sorted by number). With chapter names, only
those files are merged, in the order given.

Examples:
  tsx src/build.ts
  tsx src/build.ts 1-hello-world.md 2-other.md
  pnpm run build -- 1-hello-world.md 2-other.md

Options:
  --html            Also write dist/thesis.html (uses src/print.css if present)
  --html-only       Only build HTML (no LaTeX / PDF; for CSS or browser print)
  --no-merge-cover  Single PDF via Pandoc only (title page from YAML; no pdfunite)
  --help            Show this message

Requires: pandoc; for PDF, a LaTeX engine (xelatex or pdflatex). Optional: pdfunite (poppler) for cover merge.

Env: CI=1 or VS_WRITER_NO_ANIM=1 disables the status-line animation (for logs / CI).
`);
  process.exit(0);
}

function die(msg: string, code = 1): never {
  console.error(msg);
  process.exit(code);
}

/** Braille wave frames shown while Pandoc / PDF engine run (TTY only). */
const WAVE_FRAMES = [
  '⠉⠙⠢⣄',
  '⠊⠉⠙⠢',
  '⠜⠊⠉⠙',
  '⡤⠜⠊⠉',
  '⣀⡤⠜⠊',
  '⢤⣀⡤⠜',
  '⠣⢤⣀⡤',
  '⠑⠣⢤⣀',
] as const;

function shouldShowWave(): boolean {
  return Boolean(
    process.stdout.isTTY && !process.env.CI && process.env.VS_WRITER_NO_ANIM !== '1'
  );
}

/**
 * Runs `work` while updating a single status line with the wave animation.
 * Clears the line when done. Falls back to a plain "label …" line when not a TTY.
 */
async function withWaveLine<T>(label: string, work: () => Promise<T>): Promise<T> {
  if (!shouldShowWave()) {
    process.stdout.write(`${label} …\n`);
    return work();
  }
  let frame = 0;
  const tick = setInterval(() => {
    const f = WAVE_FRAMES[frame % WAVE_FRAMES.length];
    process.stdout.write(`\r\x1b[2K${f}  ${label}`);
    frame++;
  }, 90);
  try {
    return await work();
  } finally {
    clearInterval(tick);
    process.stdout.write('\r\x1b[2K');
  }
}

function spawnComplete(
  cmd: string,
  args: string[],
  options: { cwd: string }
): Promise<{ status: number | null; stderr: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on('data', (c: Buffer | string) =>
      out.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    );
    child.stderr?.on('data', (c: Buffer | string) =>
      err.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    );
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({
        status,
        stdout: Buffer.concat(out).toString('utf-8'),
        stderr: Buffer.concat(err).toString('utf-8'),
      });
    });
  });
}

/** Short path for logs (e.g. `dist/output.pdf`). */
function rel(p: string): string {
  const r = relative(ROOT, p);
  return r || p;
}

function which(cmd: string): string | null {
  try {
    const pathOut = execFileSync('which', [cmd], { encoding: 'utf-8' }).trim();
    return pathOut || null;
  } catch {
    return null;
  }
}

/** Resolve a TeX Live font file (OTF) to an absolute path. */
function kpsewhich(fname: string): string | null {
  try {
    const p = execFileSync('kpsewhich', [fname], { encoding: 'utf-8' }).trim();
    return p || null;
  } catch {
    return null;
  }
}

/** Paths for TeX / Pandoc (forward slashes). */
function texPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Writes repo `dist/_pandoc-fonts.tex` with fontspec paths from kpsewhich so XeLaTeX
 * finds TeX Gyre Heros/Cursor reliably. Fallback: helvet + sfdefault.
 */
function writePdfFontSnippet(): void {
  mkdirSync(DIST, { recursive: true });
  const out = join(DIST, '_pandoc-fonts.tex');
  const heros = kpsewhich('texgyreheros-regular.otf');
  if (!heros) {
    writeFileSync(
      out,
      [
        '% Fallback: sans body when texgyreheros-regular.otf is not in texmf',
        '\\usepackage[scaled=0.95]{helvet}',
        '\\renewcommand{\\familydefault}{\\sfdefault}',
        '',
      ].join('\n'),
      'utf-8'
    );
    return;
  }
  const dir = dirname(heros).replace(/\\/g, '/');
  const tex = [
    '% Auto-generated by src/build.ts (TeX Gyre from kpsewhich)',
    '\\setmainfont{texgyreheros}[',
    `  Path = ${dir}/,`,
    '  Extension = .otf,',
    '  UprightFont = texgyreheros-regular,',
    '  BoldFont = texgyreheros-bold,',
    '  ItalicFont = texgyreheros-italic,',
    '  BoldItalicFont = texgyreheros-bolditalic,',
    '  Scale = 0.96,',
    ']',
    '\\setmonofont{texgyrecursor}[',
    `  Path = ${dir}/,`,
    '  Extension = .otf,',
    '  UprightFont = texgyrecursor-regular,',
    '  BoldFont = texgyrecursor-bold,',
    '  ItalicFont = texgyrecursor-italic,',
    '  BoldItalicFont = texgyrecursor-bolditalic,',
    '  Scale = 0.88,',
    ']',
    '',
  ].join('\n');
  writeFileSync(out, tex, 'utf-8');
}

function pickPdfEngine(): 'xelatex' | 'pdflatex' {
  if (which('xelatex')) return 'xelatex';
  if (which('pdflatex')) return 'pdflatex';
  die(
    'No LaTeX engine found. Install MacTeX/BasicTeX or TeX Live, or use `pnpm exec tsx src/build.ts --html` and print from the browser.',
    1
  );
}

const CHAPTER_FILE_RE = /^\d+-.*\.md$/;

function listChapters(): string[] {
  const files = readdirSync(PROJECT).filter((f) => CHAPTER_FILE_RE.test(f));
  return files.sort((a, b) => {
    const na = Number.parseInt(a.replace(/^(\d+).*/, '$1'), 10);
    const nb = Number.parseInt(b.replace(/^(\d+).*/, '$1'), 10);
    return na - nb;
  });
}

/**
 * Resolves CLI chapter arguments to basenames under `project/`. Preserves order,
 * dedupes repeated names. Empty `requested` means all chapters (sorted).
 */
function resolveChapterFiles(requested: string[]): string[] {
  if (requested.length === 0) {
    const all = listChapters();
    if (all.length === 0) die(`No chapter files matching N-*.md in ${PROJECT}`, 1);
    return all;
  }

  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of requested) {
    const name = basename(raw.trim());
    if (!name || name === '.' || name === '..') {
      die(`Invalid chapter path: ${raw}`, 1);
    }
    if (!CHAPTER_FILE_RE.test(name)) {
      die(
        `Not a chapter file (expected project/N-name.md): ${name}`,
        1
      );
    }
    const abs = join(PROJECT, name);
    if (!existsSync(abs)) {
      die(`Chapter file not found: ${name} (${rel(abs)})`, 1);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }

  if (out.length === 0) {
    die(`No chapter files matching N-*.md in ${PROJECT}`, 1);
  }
  return out;
}

function readUtf8(p: string): string {
  return readFileSync(p, 'utf-8');
}

/** Word/character counts for the merged body (YAML front matter stripped). */
function countMergedBody(merged: string): { words: number; chars: number } {
  const withoutFm = merged.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n\s*/, '');
  const text = withoutFm.trim();
  const chars = text.length;
  const words = text.length === 0 ? 0 : text.split(/\s+/).length;
  return { words, chars };
}

function buildMergedMarkdown(
  meta: ThesisMeta,
  rawYaml: Record<string, unknown>,
  chapterFiles: string[]
): string {
  const yamlBlock = mergedYamlDocument(meta, rawYaml);
  const parts: string[] = [`---\n${yamlBlock}\n---\n\n`];

  for (const f of chapterFiles) {
    parts.push(readUtf8(join(PROJECT, f)).replace(/\r\n/g, '\n').trimEnd(), '\n\n');
  }

  return parts.join('');
}

async function runPandocPdf(
  merged: string,
  meta: ThesisMeta,
  bibPaths: string[],
  extraMeta: string[],
  outputPdfAbs: string
): Promise<void> {
  writePdfFontSnippet();
  writeBuildLatexIncludes(meta, DIST, SRC);
  const engine = pickPdfEngine();

  if (!existsSync(PANDOC_LATEX_TEMPLATE)) {
    die(`Missing LaTeX template: ${PANDOC_LATEX_TEMPLATE}`, 1);
  }

  const pandocArgs: string[] = [
    texPath(MERGED_FILE),
    '--from=markdown+smart',
    '--to=pdf',
    '--output=' + texPath(outputPdfAbs),
    '--template=' + texPath(PANDOC_LATEX_TEMPLATE),
    '--resource-path=project',
    '--include-in-header=' + texPath(join(DIST, '_pandoc-build-includes.tex')),
    '--highlight-style=kate',
    '--pdf-engine=' + engine,
    '-V',
    'geometry=left=3cm,right=3cm,top=2cm,bottom=2cm',
    ...extraMeta,
  ];

  if (bibPaths.length > 0) {
    for (const b of bibPaths) {
      pandocArgs.push('--bibliography=' + texPath(b));
    }
    pandocArgs.push(
      '--citeproc',
      '-M',
      'csl=' + texPath(CSL_PATH),
      '--lua-filter=' + texPath(LUA_FILTER_PATH)
    );
  }

  writeFileSync(MERGED_FILE, merged, 'utf-8');

  await withWaveLine('Generating PDF', async () => {
    const r = await spawnComplete('pandoc', pandocArgs, { cwd: ROOT });
    if (r.status !== 0) {
      die(
        `pandoc failed (pdf):\n${r.stderr || r.stdout || '(no output)'}`,
        r.status ?? 1
      );
    }
  });
}

const HTML_SUPPRESS_TITLE_HEADER = join(DIST, '_suppress-title-page-header.html');

async function runPandocHtml(
  merged: string,
  meta: ThesisMeta,
  bibPaths: string[]
): Promise<void> {
  mkdirSync(DIST, { recursive: true });

  const pandocArgs: string[] = [
    texPath(MERGED_FILE),
    '--from=markdown+smart',
    '--to=html5',
    '--output=' + HTML_OUT_REL,
    '--resource-path=project',
    '--standalone',
    '--highlight-style=kate',
    '--embed-resources',
  ];

  if (!meta.titlePage) {
    writeFileSync(
      HTML_SUPPRESS_TITLE_HEADER,
      [
        '<style type="text/css">',
        'header#title-block-header .title,',
        'header#title-block-header .subtitle,',
        'header#title-block-header .author,',
        'header#title-block-header .date { display: none !important; }',
        '</style>',
        '',
      ].join('\n'),
      'utf-8'
    );
    pandocArgs.push('--include-in-header=' + texPath(HTML_SUPPRESS_TITLE_HEADER));
  }

  if (bibPaths.length > 0) {
    for (const b of bibPaths) {
      pandocArgs.push('--bibliography=' + texPath(b));
    }
    pandocArgs.push(
      '--citeproc',
      '-M',
      'csl=' + texPath(CSL_PATH),
      '--lua-filter=' + texPath(LUA_FILTER_PATH)
    );
  }

  if (existsSync(PRINT_CSS)) {
    pandocArgs.push('--css=' + texPath(PRINT_CSS));
  }

  writeFileSync(MERGED_FILE, merged, 'utf-8');

  await withWaveLine('Generating HTML', async () => {
    const r = await spawnComplete('pandoc', pandocArgs, { cwd: ROOT });
    if (r.status !== 0) {
      die(
        `pandoc failed (html):\n${r.stderr || r.stdout || '(no output)'}`,
        r.status ?? 1
      );
    }
  });
}

async function main(): Promise<void> {
  if (!which('pandoc'))
    die('pandoc not found. Install: https://pandoc.org/installing.html', 1);

  if (!existsSync(FRONTMATTER)) die(`Missing ${FRONTMATTER}`, 1);

  mkdirSync(DIST, { recursive: true });

  let rawYaml: Record<string, unknown>;
  try {
    rawYaml = parseFrontmatterYaml(FRONTMATTER);
  } catch (e) {
    die(e instanceof Error ? e.message : String(e), 1);
  }

  if (rawYaml['header-includes'] !== undefined) {
    die(
      'Remove `header-includes` from project/_frontmatter.md - LaTeX preamble is generated under dist/ by the build.',
      1
    );
  }

  const meta = normalizeConfig(rawYaml);
  const bibPaths = resolveBibliographyPaths(rawYaml, PROJECT);
  if (bibPaths.length > 0) {
    if (!existsSync(CSL_PATH)) {
      die(`Missing APA CSL for citeproc: ${CSL_PATH}`, 1);
    }
    if (!existsSync(LUA_FILTER_PATH)) {
      die(`Missing Pandoc Lua filter: ${LUA_FILTER_PATH}`, 1);
    }
    for (const b of bibPaths) {
      if (!existsSync(b)) die(`Bibliography file not found: ${b}`, 1);
    }
  }

  const chapterFiles = resolveChapterFiles(chapterSelection);
  const merged = buildMergedMarkdown(meta, rawYaml, chapterFiles);
  const coverPdf = resolveCoverPdfPath(rawYaml, PROJECT);
  const { words, chars } = countMergedBody(merged);

  const chapterCount = chapterFiles.length;
  const chapterLabel = chapterCount === 1 ? 'chapter' : 'chapters';
  const chapterDetail =
    chapterSelection.length > 0
      ? ` (${chapterFiles.join(', ')})`
      : '';
  console.log('vs-writer build');
  console.log(`  chapters    ${chapterCount} ${chapterLabel}${chapterDetail}`);
  console.log(`  output      ${rel(DIST)}`);
  console.log(`  body        ${words} words · ${chars} characters`);

  if (wantHtml) {
    await runPandocHtml(merged, meta, bibPaths);
    console.log(`  html        ${rel(HTML_OUT)}`);
    if (!existsSync(PRINT_CSS)) {
      console.warn(
        `  (optional)  ${rel(PRINT_CSS)} not found — HTML uses Pandoc defaults.`
      );
    }
  }

  if (htmlOnly) {
    return;
  }

  const legacyBodyPdf = join(DIST, 'thesis-body.pdf');
  if (existsSync(legacyBodyPdf)) {
    try {
      unlinkSync(legacyBodyPdf);
    } catch {
      /* ignore */
    }
  }

  const pdfMeta: string[] = [];
  if (!noMergeCover) {
    pdfMeta.push('-M', 'titlepage=false');
  }

  if (noMergeCover) {
    await runPandocPdf(merged, meta, bibPaths, pdfMeta, PDF_OUT);
    console.log(`  pdf         ${rel(PDF_OUT)}`);
    return;
  }

  const pdfuniteCmd = which('pdfunite');
  const coverOk = Boolean(coverPdf && existsSync(coverPdf));

  if (coverOk && pdfuniteCmd) {
    const tmpBody = join(tmpdir(), `md-project-thesis-${Date.now()}.pdf`);
    try {
      await runPandocPdf(merged, meta, bibPaths, pdfMeta, tmpBody);
      await withWaveLine('Merging cover PDF', async () => {
        const r = await spawnComplete(pdfuniteCmd, [coverPdf!, tmpBody, PDF_OUT], {
          cwd: ROOT,
        });
        if (r.status !== 0) {
          die(
            `pdfunite failed:\n${r.stderr || r.stdout || '(no output)'}`,
            r.status ?? 1
          );
        }
      });
    } finally {
      if (existsSync(tmpBody)) {
        try {
          unlinkSync(tmpBody);
        } catch {
          /* ignore */
        }
      }
    }
  } else {
    if (coverPdf && !existsSync(coverPdf)) {
      console.warn(
        `  warning     cover missing (${rel(coverPdf)}) — building without cover merge.`
      );
    } else if (coverOk && !pdfuniteCmd) {
      console.warn(
        '  warning     pdfunite not found (e.g. brew install poppler) — building without cover merge.'
      );
    }
    await runPandocPdf(merged, meta, bibPaths, pdfMeta, PDF_OUT);
  }

  console.log(`  pdf         ${rel(PDF_OUT)}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
