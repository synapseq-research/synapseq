#!/usr/bin/env node
/**
 * Academic Single-File HTML Renderer for the SYNAPSE-PQ27 Technical Whitepaper.
 *
 * Reads `docs/WHITEPAPER.md` (or root `WHITEPAPER.md`, or `--input <file>`) and produces
 * a self-contained, arXiv / Paradigm-Research styled HTML edition at `docs/WHITEPAPER_PREVIEW.html`
 * (or `--output <file>`) with KaTeX math rendering, Mermaid architecture diagrams,
 * booktabs tables, collapsible TOC navigation, and an A4 print-to-PDF stylesheet.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(ROOT, 'docs');

function parseCli(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      out[a.slice(2)] = argv[++i];
    } else {
      out[a.slice(2)] = true;
    }
  }
  return out;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function slugify(text, seen) {
  const plain = String(text)
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\$[^$]+\$/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/[^\w\u4e00-\u9fff\s-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-') || 'section';
  const count = seen.get(plain) || 0;
  seen.set(plain, count + 1);
  return count === 0 ? plain : `${plain}-${count + 1}`;
}

/**
 * Splits a GFM table row on unescaped `|` characters (preserving `\|`).
 */
function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);

  const cells = [];
  let cur = '';
  let inCode = false;
  let inMath = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const prev = i > 0 ? trimmed[i - 1] : '';
    if (ch === '`' && prev !== '\\') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '$' && !inCode && prev !== '\\') {
      inMath = !inMath;
      cur += ch;
      continue;
    }
    if (ch === '|' && prev !== '\\') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparatorRow(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function parseTableAlignments(sepLine) {
  return splitTableRow(sepLine).map((c) => {
    const s = c.trim();
    if (s.startsWith(':') && s.endsWith(':')) return 'center';
    if (s.endsWith(':')) return 'right';
    return 'left';
  });
}

/**
 * Renders inline Markdown while protecting inline code and LaTeX math spans
 * before applying formatting rules.
 */
function renderInline(rawText, { inTableCell = false } = {}) {
  const tokens = [];
  const putToken = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\uE000TOK${idx}\uE001`;
  };

  let s = String(rawText);

  // Protect inline code spans first
  s = s.replace(/``([^`]+?)``/g, (_, code) => {
    const cleaned = inTableCell ? code.replace(/\\\|/g, '|') : code;
    return putToken(`<code>${escapeHtml(cleaned.trim())}</code>`);
  });
  s = s.replace(/`([^`\n]+?)`/g, (_, code) => {
    const cleaned = inTableCell ? code.replace(/\\\|/g, '|') : code;
    return putToken(`<code>${escapeHtml(cleaned)}</code>`);
  });

  // Protect inline display math `$$...$$` and inline math `$...$`
  s = s.replace(/\$\$([^$\n]+?)\$\$/g, (_, math) => {
    return putToken(`<span class="math-display-inline">$$${escapeHtml(math.trim())}$$</span>`);
  });
  s = s.replace(/(?<!\\)\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$/g, (_, math) => {
    return putToken(`<span class="math-inline">$${escapeHtml(math)}$</span>`);
  });

  if (inTableCell) {
    s = s.replace(/\\\|/g, '|');
  }

  s = escapeHtml(s);

  // Links
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    const safeHref = /^(https?:|mailto:|#|\.|\/)/i.test(href) ? href : '#';
    const external = /^https?:/i.test(safeHref) ? ' target="_blank" rel="noopener noreferrer"' : '';
    return `<a href="${safeHref}"${external}>${label}</a>`;
  });

  // Bold, italic, strikethrough
  s = s.replace(/\*\*\*([^\*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*([^\*\n]+?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(?<!\*)\*([^\*\n]+?)\*(?!\*)/g, '<em>$1</em>');
  s = s.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');

  // Restore protected tokens
  s = s.replace(/\uE000TOK(\d+)\uE001/g, (_, idx) => tokens[Number(idx)] ?? '');

  return s;
}

/**
 * Classifies formal theorem, lemma, proposition, corollary, definition, remark, and proof environments.
 */
function classifyAcademicParagraph(rawPara) {
  const trimmed = rawPara.trim();
  const theoremRe =
    /^\*\*(Theorem|Lemma|Proposition|Corollary|Definition)\s+([0-9A-Za-z.]+(?:\s*\([^)]*\))?(?:\s+and\s+(?:Theorem|Lemma)\s+[0-9A-Za-z.]+)?[^*]*?)\*\*/i;
  const tm = trimmed.match(theoremRe);
  if (tm) {
    return { kind: tm[1].toLowerCase(), boxClass: `env-box env-${tm[1].toLowerCase()}` };
  }
  if (/^\*\*Remark\s+[0-9A-Za-z.]+/i.test(trimmed)) {
    return { kind: 'remark', boxClass: 'env-box env-remark' };
  }
  if (/^\*Proof(?:\s*\([^)]*\))?\.\*/i.test(trimmed)) {
    return { kind: 'proof', boxClass: 'env-proof' };
  }
  return null;
}

/**
 * Parses technical whitepaper Markdown into semantic HTML, document metadata, and TOC entries.
 */
export function parseAcademicMarkdown(markdownText) {
  const normalized = String(markdownText).replace(/\r\n/g, '\n');

  const blockTokens = [];
  const putBlock = (html) => {
    const idx = blockTokens.length;
    blockTokens.push(html);
    return `\n\uE002BLK${idx}\uE003\n`;
  };

  // Stage 1: Extract fenced code blocks into placeholders
  let src = normalized.replace(/^```([a-zA-Z0-9_-]*)[ \t]*\n([\s\S]*?)^```[ \t]*$/gm, (_, lang, code) => {
    const cleanLang = (lang || 'text').toLowerCase();
    if (cleanLang === 'mermaid') {
      const escaped = escapeHtml(code.trimEnd());
      return putBlock(
        `<figure class="diagram-figure"><div class="mermaid-wrapper"><pre class="mermaid">${escaped}</pre></div><figcaption>Figure — Protocol Architecture and Closed-Loop Coupling Topology</figcaption></figure>`,
      );
    }
    const label = cleanLang === 'text' ? 'DIAGRAM / SPEC' : cleanLang.toUpperCase();
    return putBlock(
      `<div class="code-block"><div class="code-header"><span class="code-lang">${escapeHtml(label)}</span></div><pre><code class="language-${escapeHtml(cleanLang)}">${escapeHtml(code.replace(/\n$/, ''))}</code></pre></div>`,
    );
  });

  // Stage 2: Extract standalone display math blocks `$$ ... $$`
  src = src.replace(/(?:^|\n)[ \t]*\$\$([\s\S]*?)\$\$[ \t]*(?=\n|$)/g, (_, mathBody) => {
    return putBlock(`<div class="math-block">$$\n${escapeHtml(mathBody.trim())}\n$$</div>`);
  });

  const lines = src.split('\n');
  const toc = [];
  const seenSlugs = new Map();
  let docTitle = 'SYNAPSE-PQ27 Technical Whitepaper';
  const metaRows = [];
  const out = [];

  let i = 0;
  let capturedTitle = false;
  let inFrontMeta = false;
  let inAbstract = false;
  let abstractBuf = [];

  const flushAbstractIfNeeded = () => {
    if (!inAbstract) return;
    out.push(`<section class="abstract-block" id="abstract"><h2 class="abstract-heading">Abstract</h2>${abstractBuf.join('\n')}</section>`);
    abstractBuf = [];
    inAbstract = false;
  };

  const pushHtml = (html) => {
    if (inAbstract) abstractBuf.push(html);
    else out.push(html);
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const blkMatch = trimmed.match(/^\uE002BLK(\d+)\uE003$/);
    if (blkMatch) {
      pushHtml(blockTokens[Number(blkMatch[1])] ?? '');
      i++;
      continue;
    }

    if (!capturedTitle && /^#\s+/.test(trimmed)) {
      docTitle = trimmed.replace(/^#\s+/, '').trim();
      capturedTitle = true;
      inFrontMeta = true;
      i++;
      continue;
    }

    if (inFrontMeta) {
      const metaMatch = trimmed.match(/^\*\*([^:*]+):\*\*\s*(.+)$/);
      if (metaMatch) {
        metaRows.push({ key: metaMatch[1].trim(), valueHtml: renderInline(metaMatch[2].trim()) });
        i++;
        continue;
      }
      if (/^-{3,}$/.test(trimmed)) {
        inFrontMeta = false;
        i++;
        continue;
      }
      inFrontMeta = false;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      if (inAbstract) {
        flushAbstractIfNeeded();
      } else {
        pushHtml('<hr class="section-divider" />');
      }
      i++;
      continue;
    }

    const hMatch = trimmed.match(/^(#{2,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const rawHeading = hMatch[2].trim();
      if (level === 2 && /^abstract$/i.test(rawHeading)) {
        inAbstract = true;
        toc.push({ level: 2, id: 'abstract', text: 'Abstract' });
        i++;
        continue;
      }
      if (inAbstract) flushAbstractIfNeeded();
      const id = slugify(rawHeading, seenSlugs);
      const plainText = rawHeading
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\*([^*]+)\*/g, '$1');
      if (level <= 3) {
        toc.push({ level, id, text: plainText });
      }
      pushHtml(
        `<h${level} id="${id}" class="doc-h${level}"><a class="heading-anchor" href="#${id}" aria-hidden="true">&sect;</a>${renderInline(rawHeading)}</h${level}>`,
      );
      i++;
      continue;
    }

    // GFM tables
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorRow(lines[i + 1])) {
      const headers = splitTableRow(lines[i]);
      const aligns = parseTableAlignments(lines[i + 1]);
      i += 2;
      const bodyRows = [];
      while (i < lines.length) {
        const rowLine = lines[i].trim();
        if (!rowLine || !rowLine.includes('|') || /^\uE002BLK\d+\uE003$/.test(rowLine)) break;
        bodyRows.push(splitTableRow(lines[i]));
        i++;
      }
      const thead =
        '<thead><tr>' +
        headers
          .map((h, idx) => `<th style="text-align:${aligns[idx] || 'left'}">${renderInline(h, { inTableCell: true })}</th>`)
          .join('') +
        '</tr></thead>';
      const tbody =
        '<tbody>' +
        bodyRows
          .map(
            (r) =>
              '<tr>' +
              headers
                .map(
                  (_, idx) =>
                    `<td style="text-align:${aligns[idx] || 'left'}">${renderInline(r[idx] ?? '', { inTableCell: true })}</td>`,
                )
                .join('') +
              '</tr>',
          )
          .join('') +
        '</tbody>';
      pushHtml(`<div class="table-wrap"><table class="academic-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquotes
    if (trimmed.startsWith('>')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      pushHtml(`<blockquote class="academic-quote"><p>${renderInline(qLines.join(' '))}</p></blockquote>`);
      continue;
    }

    // Lists
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
    const olMatch = line.match(/^(\s*)(\d+)\.\s+(.+)$/);
    if (ulMatch || olMatch) {
      const isOrdered = Boolean(olMatch);
      const baseIndent = (ulMatch ? ulMatch[1] : olMatch[1]).length;
      const startNum = isOrdered ? Number(olMatch[2]) : 1;
      const items = [];

      while (i < lines.length) {
        const curLine = lines[i];
        const curTrim = curLine.trim();
        if (!curTrim) {
          let j = i + 1;
          while (j < lines.length && !lines[j].trim()) j++;
          if (j < lines.length) {
            const nextL = lines[j];
            const nextSame = isOrdered
              ? new RegExp(`^\\s{0,${baseIndent + 1}}\\d+\\.\\s+`).test(nextL)
              : new RegExp(`^\\s{0,${baseIndent + 1}}[-*+]\\s+`).test(nextL);
            const nextIndented = /^\s{2,}/.test(nextL) && !/^#{1,6}\s/.test(nextL.trim());
            if (nextSame || nextIndented) {
              i++;
              continue;
            }
          }
          break;
        }
        const mUl = !isOrdered && curLine.match(/^(\s*)[-*+]\s+(.+)$/);
        const mOl = isOrdered && curLine.match(/^(\s*)\d+\.\s+(.+)$/);
        if ((mUl && mUl[1].length <= baseIndent + 1) || (mOl && mOl[1].length <= baseIndent + 1)) {
          items.push([(mUl ? mUl[2] : mOl[2]).trim()]);
          i++;
          continue;
        }
        if (items.length > 0 && (/^\s{2,}/.test(curLine) || /^\uE002BLK\d+\uE003$/.test(curTrim))) {
          items[items.length - 1].push(curTrim);
          i++;
          continue;
        }
        break;
      }

      const renderedItems = items
        .map((chunks) => {
          const parts = [];
          let textRun = [];
          let subBullets = [];
          const flushText = () => {
            if (textRun.length) {
              parts.push(`<p>${renderInline(textRun.join(' '))}</p>`);
              textRun = [];
            }
          };
          const flushSub = () => {
            if (subBullets.length) {
              parts.push(
                '<ul class="nested-list">' + subBullets.map((b) => `<li>${renderInline(b)}</li>`).join('') + '</ul>',
              );
              subBullets = [];
            }
          };
          for (const ch of chunks) {
            const bm = ch.match(/^\uE002BLK(\d+)\uE003$/);
            if (bm) {
              flushText();
              flushSub();
              parts.push(blockTokens[Number(bm[1])] ?? '');
            } else if (/^[-*+]\s+/.test(ch)) {
              flushText();
              subBullets.push(ch.replace(/^[-*+]\s+/, ''));
            } else {
              flushSub();
              textRun.push(ch);
            }
          }
          flushText();
          flushSub();
          return `<li>${parts.join('')}</li>`;
        })
        .join('\n');

      const tag = isOrdered ? 'ol' : 'ul';
      const startAttr = isOrdered && startNum !== 1 ? ` start="${startNum}"` : '';
      pushHtml(`<${tag} class="academic-list"${startAttr}>\n${renderedItems}\n</${tag}>`);
      continue;
    }

    // Standard paragraph
    const paraLines = [];
    while (i < lines.length) {
      const l = lines[i];
      const t = l.trim();
      if (!t) break;
      if (
        /^#{1,4}\s+/.test(t) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(t) ||
        /^\uE002BLK\d+\uE003$/.test(t) ||
        /^>\s?/.test(t) ||
        /^[-*+]\s+/.test(t) ||
        /^\d+\.\s+/.test(t)
      ) {
        break;
      }
      if (t.includes('|') && i + 1 < lines.length && isTableSeparatorRow(lines[i + 1])) {
        break;
      }
      paraLines.push(t);
      i++;
    }

    const rawPara = paraLines.join(' ');
    const env = classifyAcademicParagraph(rawPara);
    if (env) {
      pushHtml(`<div class="${env.boxClass}"><p>${renderInline(rawPara)}</p></div>`);
    } else {
      pushHtml(`<p>${renderInline(rawPara)}</p>`);
    }
  }

  flushAbstractIfNeeded();

  return {
    title: docTitle,
    metaRows,
    toc,
    bodyHtml: out.join('\n'),
  };
}

function buildHtmlDocument({ title, metaRows, toc, bodyHtml, sourceRelPath, sourceSha256 }) {
  const tocListHtml = toc
    .map(
      (item) =>
        `<li class="toc-item toc-l${item.level}"><a href="#${escapeHtml(item.id)}" data-toc-id="${escapeHtml(item.id)}">${escapeHtml(item.text)}</a></li>`,
    )
    .join('\n            ');

  const printTocHtml = toc
    .filter((t) => t.level === 2)
    .map((item) => `<li><a href="#${escapeHtml(item.id)}">${escapeHtml(item.text)}</a></li>`)
    .join('\n          ');

  const metaGridHtml = metaRows
    .map((m) => `<div class="meta-row"><dt>${escapeHtml(m.key)}</dt><dd>${m.valueHtml}</dd></div>`)
    .join('\n          ');

  return `<!DOCTYPE html>
<html lang="en" data-theme="paper">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title.replace(/`/g, ''))}</title>

  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css" crossorigin="anonymous" />
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js" crossorigin="anonymous"></script>
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js" crossorigin="anonymous"></script>
  <script defer src="https://cdn.jsdelivr.net/npm/mermaid@10.9.3/dist/mermaid.min.js" crossorigin="anonymous"></script>

  <style>
    :root {
      --bg-page: #f7f7f5;
      --bg-paper: #ffffff;
      --bg-sidebar: #fafaf8;
      --bg-code: #f6f6f4;
      --bg-subtle: #f4f4f1;
      --ink-primary: #141413;
      --ink-secondary: #2e2e2c;
      --ink-muted: #666660;
      --border-light: #e4e4df;
      --border-strong: #1c1c1a;
      --accent: #1d4e89;
      --accent-soft: #eef3f8;
      --theorem-bg: #fafbfd;
      --theorem-bar: #1d4e89;
      --lemma-bg: #f8fbf9;
      --lemma-bar: #2b6a4e;
      --shadow-paper: 0 1px 4px rgba(0, 0, 0, 0.04);
      --font-serif: "Charter", "Iowan Old Style", "Georgia", "Cambria", "Noto Serif CJK SC", "Times New Roman", serif;
      --font-sans: -apple-system, BlinkMacSystemFont, "Inter", "Helvetica Neue", "Segoe UI", sans-serif;
      --font-mono: "JetBrains Mono", "SFMono-Regular", Menlo, Consolas, monospace;
    }

    html[data-theme="sepia"] {
      --bg-page: #efe9dc;
      --bg-paper: #fbf8f1;
      --bg-sidebar: #f5f0e4;
      --bg-code: #f2ecde;
      --bg-subtle: #efe8d8;
      --ink-primary: #262018;
      --ink-secondary: #3f362a;
      --ink-muted: #756856;
      --border-light: #dfd6c3;
      --border-strong: #3f362a;
      --accent: #8c3b1e;
      --accent-soft: #f5eadf;
      --theorem-bg: #f7f1e5;
      --theorem-bar: #8c3b1e;
      --lemma-bg: #f0f4ec;
      --lemma-bar: #2f5e3e;
    }

    html[data-theme="dark"] {
      --bg-page: #0e1116;
      --bg-paper: #141820;
      --bg-sidebar: #11151c;
      --bg-code: #1b212c;
      --bg-subtle: #1a202a;
      --ink-primary: #eceff4;
      --ink-secondary: #c8d0dc;
      --ink-muted: #8a95a6;
      --border-light: #252e3d;
      --border-strong: #c8d0dc;
      --accent: #7aa7e0;
      --accent-soft: #1a273b;
      --theorem-bg: #171e2b;
      --theorem-bar: #7aa7e0;
      --lemma-bg: #15221e;
      --lemma-bar: #58b88a;
      --shadow-paper: 0 2px 12px rgba(0, 0, 0, 0.35);
    }

    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; font-size: 16px; }

    body {
      margin: 0;
      background: var(--bg-page);
      color: var(--ink-primary);
      font-family: var(--font-serif);
      line-height: 1.72;
      -webkit-font-smoothing: antialiased;
    }

    .topbar {
      position: sticky;
      top: 0;
      z-index: 40;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 20px;
      background: var(--bg-sidebar);
      border-bottom: 1px solid var(--border-light);
      font-family: var(--font-sans);
      font-size: 12.5px;
    }

    .topbar-left {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }

    .topbar-doc-label {
      color: var(--ink-muted);
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .topbar-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }

    .btn {
      appearance: none;
      border: 1px solid var(--border-light);
      background: var(--bg-paper);
      color: var(--ink-secondary);
      font-family: var(--font-sans);
      font-size: 12px;
      font-weight: 500;
      padding: 5px 10px;
      border-radius: 4px;
      cursor: pointer;
    }

    .btn:hover { border-color: var(--ink-muted); color: var(--ink-primary); }
    .btn-primary {
      background: var(--ink-primary);
      border-color: var(--ink-primary);
      color: var(--bg-paper);
    }
    .btn-primary:hover { opacity: 0.88; color: var(--bg-paper); }

    .layout {
      display: grid;
      grid-template-columns: 264px minmax(0, 1fr);
      max-width: 1320px;
      margin: 0 auto;
      min-height: calc(100vh - 44px);
    }

    .sidebar {
      position: sticky;
      top: 44px;
      height: calc(100vh - 44px);
      overflow-y: auto;
      padding: 24px 16px 40px;
      background: var(--bg-sidebar);
      border-right: 1px solid var(--border-light);
      font-family: var(--font-sans);
    }

    .sidebar-title {
      font-size: 10.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--ink-muted);
      margin: 0 0 10px 8px;
    }

    .toc-list { list-style: none; margin: 0; padding: 0; }

    .toc-item a {
      display: block;
      padding: 4px 8px;
      margin: 1px 0;
      color: var(--ink-secondary);
      text-decoration: none;
      font-size: 12.5px;
      line-height: 1.42;
      border-left: 2px solid transparent;
    }

    .toc-item.toc-l3 a {
      padding-left: 18px;
      font-size: 11.8px;
      color: var(--ink-muted);
    }

    .toc-item a:hover { color: var(--ink-primary); }
    .toc-item a.active {
      color: var(--accent);
      border-left-color: var(--accent);
      font-weight: 600;
    }

    .paper-stage {
      padding: 32px 32px 72px;
      min-width: 0;
    }

    .paper {
      max-width: 840px;
      margin: 0 auto;
      background: var(--bg-paper);
      padding: 60px 68px 72px;
      border: 1px solid var(--border-light);
      box-shadow: var(--shadow-paper);
    }

    /* arXiv / Journal Frontispiece Header */
    .paper-header {
      padding-bottom: 24px;
      margin-bottom: 28px;
      border-bottom: 1.5px solid var(--border-strong);
    }

    h1.paper-title {
      font-family: var(--font-serif);
      font-size: 1.88rem;
      line-height: 1.28;
      font-weight: 700;
      margin: 0 0 22px;
      color: var(--ink-primary);
      letter-spacing: -0.012em;
    }

    .meta-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 6px;
      margin: 0;
      padding: 12px 0 0;
      border-top: 1px solid var(--border-light);
      font-family: var(--font-sans);
      font-size: 12.5px;
    }

    .meta-row {
      display: grid;
      grid-template-columns: 190px minmax(0, 1fr);
      gap: 10px;
      align-items: baseline;
    }

    .meta-row dt { font-weight: 600; color: var(--ink-primary); }
    .meta-row dd { margin: 0; color: var(--ink-secondary); }

    .print-toc {
      display: none;
      margin: 16px 0 22px;
      padding: 12px 16px;
      border-top: 1px solid #cbd5e1;
      border-bottom: 1px solid #cbd5e1;
      font-family: var(--font-sans);
      font-size: 10.5px;
    }
    .print-toc h3 { margin: 0 0 6px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
    .print-toc ol { margin: 0; padding-left: 18px; columns: 2; column-gap: 24px; }
    .print-toc li { margin: 2px 0; }
    .print-toc a { color: #141413; text-decoration: none; }

    /* Abstract */
    .abstract-block {
      margin: 22px 18px 34px;
      padding: 0 18px;
      border-left: 2px solid var(--border-light);
      font-size: 0.95rem;
    }

    .abstract-heading {
      font-family: var(--font-sans);
      font-size: 0.85rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.09em;
      color: var(--ink-primary);
      margin: 0 0 10px;
    }

    /* Headings */
    h2.doc-h2 {
      font-family: var(--font-serif);
      font-size: 1.4rem;
      font-weight: 700;
      margin: 2.3rem 0 0.85rem;
      padding-bottom: 0.35rem;
      border-bottom: 1px solid var(--border-light);
      color: var(--ink-primary);
      scroll-margin-top: 64px;
    }

    h3.doc-h3 {
      font-family: var(--font-serif);
      font-size: 1.14rem;
      font-weight: 700;
      margin: 1.65rem 0 0.6rem;
      color: var(--ink-primary);
      scroll-margin-top: 64px;
    }

    h4.doc-h4 {
      font-family: var(--font-sans);
      font-size: 0.96rem;
      font-weight: 700;
      margin: 1.25rem 0 0.45rem;
      color: var(--ink-secondary);
      scroll-margin-top: 64px;
    }

    .heading-anchor {
      color: var(--ink-muted);
      text-decoration: none;
      margin-right: 6px;
      opacity: 0;
      font-weight: 400;
    }
    h2:hover .heading-anchor, h3:hover .heading-anchor, h4:hover .heading-anchor { opacity: 0.65; }

    p { margin: 0 0 1em; text-align: justify; hyphens: auto; }
    a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
    hr.section-divider { border: 0; border-top: 1px solid var(--border-light); margin: 2rem 0; }

    .academic-list { margin: 0.55em 0 1.05em; padding-left: 1.55em; }
    .academic-list li { margin-bottom: 0.45em; }
    .academic-list li > p { margin: 0 0 0.4em; }
    .academic-list li > p:last-child { margin-bottom: 0; }
    .nested-list { margin: 0.35em 0 0.45em; padding-left: 1.4em; }

    /* Formal Mathematical Environments */
    .env-box {
      margin: 1.2rem 0;
      padding: 12px 16px;
      border-left: 3px solid var(--theorem-bar);
      background: var(--theorem-bg);
    }
    .env-box p:last-child { margin-bottom: 0; }
    .env-lemma, .env-corollary, .env-proposition {
      border-left-color: var(--lemma-bar);
      background: var(--lemma-bg);
    }
    .env-definition, .env-remark {
      border-left-color: var(--ink-muted);
      background: var(--bg-subtle);
    }
    .env-proof {
      margin: 0.7rem 0 1.25rem;
      padding: 2px 0 2px 16px;
      border-left: 1.5px solid var(--border-light);
      color: var(--ink-secondary);
    }
    .env-proof p:last-child { margin-bottom: 0; }

    .academic-quote {
      margin: 1rem 0;
      padding: 8px 14px;
      border-left: 2px solid var(--border-strong);
      color: var(--ink-secondary);
    }

    code {
      font-family: var(--font-mono);
      font-size: 0.84em;
      background: var(--bg-code);
      padding: 0.1em 0.32em;
      border-radius: 3px;
      word-break: break-word;
    }

    .code-block {
      margin: 1.2rem 0;
      border: 1px solid var(--border-light);
      background: var(--bg-code);
    }
    .code-header {
      padding: 4px 12px;
      font-family: var(--font-sans);
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.06em;
      color: var(--ink-muted);
      border-bottom: 1px solid var(--border-light);
    }
    .code-block pre {
      margin: 0;
      padding: 12px 14px;
      overflow-x: auto;
      font-family: var(--font-mono);
      font-size: 12px;
      line-height: 1.48;
    }
    .code-block pre code {
      background: transparent;
      padding: 0;
      font-size: inherit;
      word-break: normal;
    }

    .math-block {
      margin: 1.1rem 0;
      padding: 6px 10px;
      overflow-x: auto;
      text-align: center;
      font-size: 1.01rem;
    }
    .katex-display { margin: 0.25em 0 !important; overflow-x: auto; overflow-y: hidden; }

    .diagram-figure {
      margin: 1.5rem 0;
      padding: 16px;
      border: 1px solid var(--border-light);
      background: var(--bg-paper);
      text-align: center;
    }
    .mermaid-wrapper { overflow-x: auto; }
    .diagram-figure pre.mermaid {
      margin: 0;
      font-family: var(--font-mono);
      font-size: 11.5px;
      text-align: left;
      white-space: pre-wrap;
    }
    .diagram-figure figcaption {
      margin-top: 10px;
      font-family: var(--font-serif);
      font-size: 0.88rem;
      color: var(--ink-muted);
      font-style: italic;
    }

    /* Booktabs Tables */
    .table-wrap { margin: 1.3rem 0; overflow-x: auto; }
    table.academic-table {
      width: 100%;
      border-collapse: collapse;
      font-family: var(--font-sans);
      font-size: 12.6px;
      line-height: 1.48;
      border-top: 1.5px solid var(--border-strong);
      border-bottom: 1.5px solid var(--border-strong);
    }
    table.academic-table th {
      padding: 8px 9px;
      font-weight: 600;
      color: var(--ink-primary);
      border-bottom: 1px solid var(--border-strong);
      vertical-align: bottom;
    }
    table.academic-table td {
      padding: 7px 9px;
      border-bottom: 1px solid var(--border-light);
      vertical-align: top;
      color: var(--ink-secondary);
    }
    table.academic-table tbody tr:last-child td { border-bottom: 0; }

    .paper-footer {
      margin-top: 48px;
      padding-top: 14px;
      border-top: 1px solid var(--border-light);
      font-family: var(--font-sans);
      font-size: 11.5px;
      color: var(--ink-muted);
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
    }

    @media (max-width: 1040px) {
      .layout { grid-template-columns: 1fr; }
      .sidebar {
        display: none;
        position: fixed;
        inset: 44px 0 0 0;
        width: 280px;
        max-width: 85vw;
        z-index: 50;
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.22);
      }
      .sidebar.open { display: block; }
      .paper-stage { padding: 14px 10px 44px; }
      .paper { padding: 28px 20px 44px; }
      .meta-row { grid-template-columns: 1fr; gap: 2px; }
      .abstract-block { margin: 18px 0 24px; }
    }

    @page {
      size: A4;
      margin: 18mm 16mm 20mm 16mm;
    }

    @media print {
      html, html[data-theme="dark"], html[data-theme="sepia"] {
        --bg-page: #ffffff;
        --bg-paper: #ffffff;
        --bg-sidebar: #ffffff;
        --bg-code: #f8f8f6;
        --bg-subtle: #f8f8f6;
        --ink-primary: #111111;
        --ink-secondary: #222222;
        --ink-muted: #555555;
        --border-light: #d0d0cb;
        --border-strong: #111111;
        --accent: #1d4e89;
        --theorem-bg: #fafaf8;
        --lemma-bg: #fafaf8;
      }

      .topbar, .sidebar, .heading-anchor { display: none !important; }
      .layout { display: block; max-width: none; }
      .paper-stage { padding: 0; }
      .paper {
        max-width: none;
        margin: 0;
        padding: 0;
        border: 0;
        box-shadow: none;
      }
      .print-toc { display: block; }
      body { font-size: 10pt; line-height: 1.54; }
      h1.paper-title { font-size: 16.5pt; }
      h2.doc-h2 { font-size: 12.5pt; break-after: avoid; page-break-after: avoid; }
      h3.doc-h3, h4.doc-h4 { break-after: avoid; page-break-after: avoid; }
      .env-box, .abstract-block, .code-block, .diagram-figure, .math-block, tr {
        break-inside: avoid;
        page-break-inside: avoid;
      }
      .code-block pre { white-space: pre-wrap; word-break: break-word; font-size: 8.2pt; }
      table.academic-table { font-size: 8.5pt; }
      a { color: #111111; text-decoration: none; }
    }
  </style>
</head>
<body>
  <header class="topbar" role="banner">
    <div class="topbar-left">
      <button class="btn" id="tocToggleBtn" type="button" title="Toggle Contents">Contents</button>
      <span class="topbar-doc-label">SYNAPSE-PQ27 &mdash; Technical Paper</span>
    </div>
    <div class="topbar-actions">
      <button class="btn" data-set-theme="paper" type="button">Light</button>
      <button class="btn" data-set-theme="sepia" type="button">Sepia</button>
      <button class="btn" data-set-theme="dark" type="button">Dark</button>
      <button class="btn btn-primary" id="printPdfBtn" type="button">Print / PDF</button>
    </div>
  </header>

  <div class="layout">
    <aside class="sidebar" id="sidebar" aria-label="Contents">
      <div class="sidebar-title">Contents</div>
      <nav>
        <ul class="toc-list">
            ${tocListHtml}
        </ul>
      </nav>
    </aside>

    <main class="paper-stage">
      <article class="paper">
        <header class="paper-header">
          <h1 class="paper-title">${renderInline(title)}</h1>
          <dl class="meta-grid">
          ${metaGridHtml}
          </dl>
        </header>

        <nav class="print-toc" aria-label="Printable Contents">
          <h3>Contents</h3>
          <ol>
          ${printTocHtml}
          </ol>
        </nav>

        ${bodyHtml}

        <footer class="paper-footer">
          <span>Source: <code>${escapeHtml(sourceRelPath)}</code></span>
          <span>SHA-256: <code>${escapeHtml(sourceSha256.slice(0, 18))}...</code></span>
        </footer>
      </article>
    </main>
  </div>

  <script>
    (function () {
      const root = document.documentElement;
      const savedTheme = localStorage.getItem('synapse-wp-theme');
      if (savedTheme && ['paper', 'sepia', 'dark'].includes(savedTheme)) {
        root.setAttribute('data-theme', savedTheme);
      }

      document.querySelectorAll('[data-set-theme]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const theme = btn.getAttribute('data-set-theme');
          root.setAttribute('data-theme', theme);
          try { localStorage.setItem('synapse-wp-theme', theme); } catch {}
        });
      });

      const sidebar = document.getElementById('sidebar');
      const tocToggleBtn = document.getElementById('tocToggleBtn');
      if (tocToggleBtn && sidebar) {
        tocToggleBtn.addEventListener('click', () => sidebar.classList.toggle('open'));
        sidebar.querySelectorAll('a').forEach((a) => {
          a.addEventListener('click', () => sidebar.classList.remove('open'));
        });
      }

      const printBtn = document.getElementById('printPdfBtn');
      if (printBtn) {
        printBtn.addEventListener('click', () => window.print());
      }

      const tocLinks = new Map();
      document.querySelectorAll('.toc-list a[data-toc-id]').forEach((a) => {
        tocLinks.set(a.getAttribute('data-toc-id'), a);
      });
      const headings = Array.from(document.querySelectorAll('section#abstract, h2.doc-h2, h3.doc-h3'));
      if ('IntersectionObserver' in window && headings.length > 0) {
        const observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (entry.isIntersecting) {
                tocLinks.forEach((el) => el.classList.remove('active'));
                const active = tocLinks.get(entry.target.id);
                if (active) active.classList.add('active');
              }
            }
          },
          { rootMargin: '-12% 0px -75% 0px', threshold: 0 },
        );
        headings.forEach((h) => observer.observe(h));
      }

      window.addEventListener('DOMContentLoaded', () => {
        if (typeof window.renderMathInElement === 'function') {
          window.renderMathInElement(document.querySelector('.paper'), {
            delimiters: [
              { left: '$$', right: '$$', display: true },
              { left: '$', right: '$', display: false },
            ],
            throwOnError: false,
            strict: false,
          });
        }
        if (window.mermaid && typeof window.mermaid.initialize === 'function') {
          try {
            window.mermaid.initialize({
              startOnLoad: true,
              securityLevel: 'strict',
              theme: root.getAttribute('data-theme') === 'dark' ? 'dark' : 'neutral',
            });
          } catch {}
        }
      });
    })();
  </script>
</body>
</html>
`;
}

export function renderWhitepaperHtml({ inputPath = null, outputPath = null } = {}) {
  const candidates = [
    path.join(DOCS_DIR, 'WHITEPAPER.md'),
    path.join(ROOT, 'WHITEPAPER.md'),
  ];
  const resolvedInput = inputPath
    ? path.resolve(inputPath)
    : candidates.find((p) => fs.existsSync(p));

  if (!resolvedInput || !fs.existsSync(resolvedInput)) {
    throw new Error(`Whitepaper markdown not found (checked ${inputPath || candidates.join(', ')})`);
  }

  const resolvedOutput = outputPath ? path.resolve(outputPath) : path.join(DOCS_DIR, 'WHITEPAPER_PREVIEW.html');
  const mdRaw = fs.readFileSync(resolvedInput, 'utf8');
  const sourceSha256 = '0x' + crypto.createHash('sha256').update(mdRaw, 'utf8').digest('hex');
  const sourceRelPath = path.relative(ROOT, resolvedInput).replace(/\\/g, '/');

  const parsed = parseAcademicMarkdown(mdRaw);
  const html = buildHtmlDocument({
    title: parsed.title,
    metaRows: parsed.metaRows,
    toc: parsed.toc,
    bodyHtml: parsed.bodyHtml,
    sourceRelPath,
    sourceSha256,
  });

  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
  fs.writeFileSync(resolvedOutput, html, 'utf8');

  return {
    inputPath: resolvedInput,
    outputPath: resolvedOutput,
    sourceBytes: Buffer.byteLength(mdRaw, 'utf8'),
    htmlBytes: Buffer.byteLength(html, 'utf8'),
    sourceSha256,
    tocEntries: parsed.toc.length,
    title: parsed.title,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  try {
    const args = parseCli(process.argv.slice(2));
    const res = renderWhitepaperHtml({
      inputPath: args.input || null,
      outputPath: args.output || null,
    });
    console.log('Whitepaper HTML rendered:');
    console.log(`  Source:   ${path.relative(ROOT, res.inputPath)} (${res.sourceBytes} bytes)`);
    console.log(`  Output:   ${path.relative(ROOT, res.outputPath)} (${res.htmlBytes} bytes)`);
    console.log(`  Sections: ${res.tocEntries}`);
  } catch (err) {
    console.error('[render-whitepaper-html error]', err?.message || err);
    process.exit(1);
  }
}
