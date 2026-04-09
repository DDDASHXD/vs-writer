#!/usr/bin/env npx tsx
/**
 * Assembles `project/_frontmatter.md` (or `project/<bundle>/_frontmatter.md`) + numbered
 * chapter markdown, then:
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
  resolveLatexTemplatePath,
  writeBuildLatexIncludes,
  type MergedYamlOptions,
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
/** Root content folder; bundles live at `project/<name>/`. */
const PROJECT_BASE = join(ROOT, 'project');
/** Build outputs (PDF, HTML, merged md, generated TeX snippets). */
const DIST = join(ROOT, 'dist');
const CSL_PATH = join(SRC, 'csl', 'apa.csl');
const LUA_FILTER_PATH = join(SRC, 'pagebreak-before-refs.lua');
/** Extends Pandoc’s default `.latex` template with `toc-own-page` (see `src/pandoc-default.latex`). */
const PANDOC_LATEX_TEMPLATE = join(SRC, 'pandoc-default.latex');
const PRINT_CSS = join(SRC, 'print.css');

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

/** Positional CLI args (bundle name and/or chapter files). */
const positionalArgs: string[] = [];

for (const a of args) {
  if (KNOWN_FLAGS.has(a)) continue;
  if (a === '--') continue;
  if (a.startsWith('-')) {
    die(`Unknown option: ${a} (try --help)`, 1);
  }
  positionalArgs.push(a);
}

if (wantHelp) {
  console.log(`Usage: tsx src/build.ts [options] [bundle] [chapter.md ...]

Builds dist/output.pdf from project markdown + bibliography.
project/_frontmatter.md is always prepended (or project/<bundle>/_frontmatter.md
when the first argument names a bundle folder). With no chapter arguments, every
N-*.md file in that folder is included (sorted by number).

Examples:
  tsx src/build.ts
  tsx src/build.ts my-bundle             # project/my-bundle/ -> dist/my-bundle/
  tsx src/build.ts 1-hello-world.md 2-other.md
  pnpm run build -- my-bundle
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
 * Writes `dist/.../_pandoc-fonts.tex` with fontspec paths from kpsewhich so XeLaTeX
 * finds TeX Gyre Heros/Cursor reliably. Fallback: helvet + sfdefault.
 */
function writePdfFontSnippet(distDir: string): void {
  mkdirSync(distDir, { recursive: true });
  const out = join(distDir, '_pandoc-fonts.tex');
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

/**
 * First positional is a bundle name if it is not an N-*.md chapter and
 * `project/<name>/_frontmatter.md` exists.
 */
function splitBundleAndChapters(positional: string[]): {
  bundleName: string | null;
  chapterArgs: string[];
} {
  if (positional.length === 0) {
    return { bundleName: null, chapterArgs: [] };
  }
  const first = positional[0]!.trim();
  if (CHAPTER_FILE_RE.test(first)) {
    return { bundleName: null, chapterArgs: [...positional] };
  }
  const bundleFrontmatter = join(PROJECT_BASE, first, '_frontmatter.md');
  if (existsSync(bundleFrontmatter)) {
    return { bundleName: first, chapterArgs: positional.slice(1) };
  }
  die(
    `Unknown first argument "${first}". Expected project/${first}/_frontmatter.md or an N-*.md chapter file.`,
    1
  );
}

function listChapters(projectDir: string): string[] {
  const files = readdirSync(projectDir).filter((f) => CHAPTER_FILE_RE.test(f));
  return files.sort((a, b) => {
    const na = Number.parseInt(a.replace(/^(\d+).*/, '$1'), 10);
    const nb = Number.parseInt(b.replace(/^(\d+).*/, '$1'), 10);
    return na - nb;
  });
}

/**
 * Resolves CLI chapter arguments to basenames under `projectDir`. Preserves order,
 * dedupes repeated names. Empty `requested` means all chapters (sorted).
 */
function resolveChapterFiles(requested: string[], projectDir: string): string[] {
  if (requested.length === 0) {
    const all = listChapters(projectDir);
    if (all.length === 0) {
      die(`No chapter files matching N-*.md in ${rel(projectDir)}`, 1);
    }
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
      die(`Not a chapter file (expected N-name.md): ${name}`, 1);
    }
    const abs = join(projectDir, name);
    if (!existsSync(abs)) {
      die(`Chapter file not found: ${name} (${rel(abs)})`, 1);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }

  if (out.length === 0) {
    die(`No chapter files matching N-*.md in ${rel(projectDir)}`, 1);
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
  chapterFiles: string[],
  projectDir: string,
  mergedYamlOptions?: MergedYamlOptions
): string {
  const yamlBlock = mergedYamlDocument(meta, rawYaml, mergedYamlOptions);
  const parts: string[] = [`---\n${yamlBlock}\n---\n\n`];

  for (const f of chapterFiles) {
    parts.push(readUtf8(join(projectDir, f)).replace(/\r\n/g, '\n').trimEnd(), '\n\n');
  }

  return parts.join('');
}

/** Forward-slash path from repo root for TeX `\\input` (cwd = repo root when Pandoc runs). */
function fontsTexRelFromDist(distDir: string): string {
  return rel(join(distDir, '_pandoc-fonts.tex')).replace(/\\/g, '/');
}

function pandocResourcePath(bundleName: string | null): string {
  const base = texPath(join('project', bundleName ?? ''));
  if (!bundleName) return 'project';
  return `project:${base}`;
}

type PandocPdfContext = {
  distDir: string;
  mergedFile: string;
  resourcePath: string;
  latexTemplate: string;
  useThesisHeaderIncludes: boolean;
  useDefaultGeometry: boolean;
};

async function runPandocPdf(
  merged: string,
  meta: ThesisMeta,
  bibPaths: string[],
  extraMeta: string[],
  outputPdfAbs: string,
  ctx: PandocPdfContext
): Promise<void> {
  const fontsRel = fontsTexRelFromDist(ctx.distDir);
  writePdfFontSnippet(ctx.distDir);
  if (ctx.useThesisHeaderIncludes) {
    writeBuildLatexIncludes(meta, ctx.distDir, SRC, fontsRel);
  }

  const engine = pickPdfEngine();

  if (!existsSync(ctx.latexTemplate)) {
    die(`Missing LaTeX template: ${ctx.latexTemplate}`, 1);
  }

  const pandocArgs: string[] = [
    texPath(ctx.mergedFile),
    '--from=markdown+smart+raw_tex',
    '--to=pdf',
    '--output=' + texPath(outputPdfAbs),
    '--template=' + texPath(ctx.latexTemplate),
    '--resource-path=' + ctx.resourcePath,
    '--highlight-style=kate',
    '--pdf-engine=' + engine,
    ...extraMeta,
  ];

  if (ctx.useThesisHeaderIncludes) {
    pandocArgs.push(
      '--include-in-header=' +
        texPath(join(ctx.distDir, '_pandoc-build-includes.tex'))
    );
  }
  if (ctx.useDefaultGeometry) {
    pandocArgs.push('-V', 'geometry=left=3cm,right=3cm,top=2cm,bottom=2cm');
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

  writeFileSync(ctx.mergedFile, merged, 'utf-8');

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

type PandocHtmlContext = {
  distDir: string;
  mergedFile: string;
  htmlOutRel: string;
  resourcePath: string;
};

async function runPandocHtml(
  merged: string,
  meta: ThesisMeta,
  bibPaths: string[],
  ctx: PandocHtmlContext
): Promise<void> {
  mkdirSync(ctx.distDir, { recursive: true });

  const pandocArgs: string[] = [
    texPath(ctx.mergedFile),
    '--from=markdown+smart+raw_tex',
    '--to=html5',
    '--output=' + ctx.htmlOutRel,
    '--resource-path=' + ctx.resourcePath,
    '--standalone',
    '--highlight-style=kate',
    '--embed-resources',
  ];

  if (!meta.titlePage) {
    const suppressPath = join(ctx.distDir, '_suppress-title-page-header.html');
    writeFileSync(
      suppressPath,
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
    pandocArgs.push('--include-in-header=' + texPath(suppressPath));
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

  writeFileSync(ctx.mergedFile, merged, 'utf-8');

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

  const { bundleName, chapterArgs } = splitBundleAndChapters(positionalArgs);
  const activeProjectDir = bundleName
    ? join(PROJECT_BASE, bundleName)
    : PROJECT_BASE;
  const distDir = bundleName ? join(DIST, bundleName) : DIST;
  const frontmatterPath = join(activeProjectDir, '_frontmatter.md');
  const mergedFile = join(distDir, '_merged.md');
  const pdfOut = join(distDir, 'output.pdf');
  const htmlOutRel = bundleName
    ? join('dist', bundleName, 'thesis.html')
    : join('dist', 'thesis.html');
  const htmlOutAbs = join(ROOT, htmlOutRel);
  const resourcePath = pandocResourcePath(bundleName);

  if (!existsSync(frontmatterPath)) die(`Missing ${frontmatterPath}`, 1);

  mkdirSync(distDir, { recursive: true });

  let rawYaml: Record<string, unknown>;
  try {
    rawYaml = parseFrontmatterYaml(frontmatterPath);
  } catch (e) {
    die(e instanceof Error ? e.message : String(e), 1);
  }

  if (rawYaml['header-includes'] !== undefined) {
    die(
      'Remove `header-includes` from front matter — LaTeX preamble is generated under dist/ by the build.',
      1
    );
  }

  const meta = normalizeConfig(rawYaml);
  const bibPaths = resolveBibliographyPaths(rawYaml, activeProjectDir);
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

  const customLatex = resolveLatexTemplatePath(rawYaml, activeProjectDir);
  const mergedYamlOpts: MergedYamlOptions | undefined = customLatex
    ? { fontsIncludeRel: fontsTexRelFromDist(distDir) }
    : undefined;

  const chapterFiles = resolveChapterFiles(chapterArgs, activeProjectDir);
  const merged = buildMergedMarkdown(
    meta,
    rawYaml,
    chapterFiles,
    activeProjectDir,
    mergedYamlOpts
  );
  const coverPdf = resolveCoverPdfPath(rawYaml, activeProjectDir);
  const { words, chars } = countMergedBody(merged);

  const pdfCtx: PandocPdfContext = {
    distDir,
    mergedFile,
    resourcePath,
    latexTemplate: customLatex ?? PANDOC_LATEX_TEMPLATE,
    useThesisHeaderIncludes: customLatex === null,
    useDefaultGeometry: customLatex === null,
  };

  const htmlCtx: PandocHtmlContext = {
    distDir,
    mergedFile,
    htmlOutRel,
    resourcePath,
  };

  const chapterCount = chapterFiles.length;
  const chapterLabel = chapterCount === 1 ? 'chapter' : 'chapters';
  const chapterDetail =
    chapterArgs.length > 0 ? ` (${chapterFiles.join(', ')})` : '';
  const bundleLabel = bundleName ? `project/${bundleName}/` : 'project/';
  console.log('vs-writer build');
  console.log(`  bundle      ${bundleLabel}`);
  console.log(`  chapters    ${chapterCount} ${chapterLabel}${chapterDetail}`);
  console.log(`  output      ${rel(distDir)}`);
  console.log(`  body        ${words} words · ${chars} characters`);

  if (wantHtml) {
    await runPandocHtml(merged, meta, bibPaths, htmlCtx);
    console.log(`  html        ${rel(htmlOutAbs)}`);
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
    await runPandocPdf(merged, meta, bibPaths, pdfMeta, pdfOut, pdfCtx);
    console.log(`  pdf         ${rel(pdfOut)}`);
    return;
  }

  const pdfuniteCmd = which('pdfunite');
  const coverOk = Boolean(coverPdf && existsSync(coverPdf));

  if (coverOk && pdfuniteCmd) {
    const tmpBody = join(tmpdir(), `md-project-thesis-${Date.now()}.pdf`);
    try {
      await runPandocPdf(merged, meta, bibPaths, pdfMeta, tmpBody, pdfCtx);
      await withWaveLine('Merging cover PDF', async () => {
        const r = await spawnComplete(pdfuniteCmd, [coverPdf!, tmpBody, pdfOut], {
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
    await runPandocPdf(merged, meta, bibPaths, pdfMeta, pdfOut, pdfCtx);
  }

  console.log(`  pdf         ${rel(pdfOut)}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
