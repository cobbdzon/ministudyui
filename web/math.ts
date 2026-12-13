// Content rendering: the one place where untrusted text becomes DOM.
// Markdown is parsed with raw HTML disabled, then KaTeX auto-renders math.

import { Marked } from 'marked';

export function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const MATH_TOKEN = 'MINISTUDYMATHSPAN';

function safeUrl(raw: string): string {
  const url = String(raw ?? '').trim();
  // Browsers strip ASCII whitespace/control characters while parsing URLs, so
  // "java\tscript:..." must be checked after removing them, not just trimmed.
  const normalized = url.replace(/[\u0000-\u0020]/g, '');
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(normalized)?.[1]?.toLowerCase();
  if (scheme && scheme !== 'http' && scheme !== 'https' && scheme !== 'mailto') return '#';
  // Protocol-relative URLs silently navigate to another origin; shared content
  // is untrusted, so only explicit http(s)/mailto or local paths are allowed.
  if (!scheme && url.startsWith('//')) return '#';
  return escapeHtml(url);
}

const renderer = {
  // Never let user-written HTML through — markdown is the only markup allowed.
  html({ text }: { text: string }) {
    return escapeHtml(text);
  },
  text(this: { parser?: { parseInline: (tokens: never) => string } }, { text, tokens }: { text: string; tokens?: unknown[] }): string {
    // marked's default text renderer returns `inRawBlock` (escaped) text raw,
    // so a token like `x <pre><svg/onload=...>` would survive into innerHTML.
    // Escape plain text; only recurse via the parser marked itself supplies
    // on the renderer when there are real inline tokens.
    if (tokens?.length && this?.parser) return this.parser.parseInline(tokens as never);
    return escapeHtml(text);
  },
  link({ href, title, text }: { href: string; title?: string | null; text: string }) {
    const t = title ? ` title="${escapeHtml(title)}"` : '';
    // The label is raw source text, not parsed inline tokens: render it as
    // text so HTML written inside a link label cannot reach the DOM.
    return `<a href="${safeUrl(href)}"${t} target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`;
  },
  image({ href, title, text }: { href: string; title?: string | null; text: string }) {
    const t = title ? ` title="${escapeHtml(title)}"` : '';
    return `<img src="${safeUrl(href)}" alt="${escapeHtml(text)}"${t} loading="lazy">`;
  },
};

const parser: Marked = new Marked({ gfm: true, breaks: true, renderer });

// Hide math from the markdown parser so `_`, `*`, `|` etc. inside a formula
// cannot be turned into emphasis or table cells. KaTeX sees it again below.
function hideMath(source: string): { text: string; spans: string[]; token: string } {
  let token = MATH_TOKEN;
  while (source.includes(token)) token += 'X';
  const spans: string[] = [];
  const stash = (span: string) => {
    spans.push(span);
    return `${token}${spans.length - 1}${token}`;
  };
  const text = source
    .replace(/\$\$[\s\S]+?\$\$/g, stash)
    .replace(/(?<!\$)\$(?!\$)([^\n$]+?)(?<!\$)\$(?!\$)/g, stash);
  return { text, spans, token };
}

function showMath(html: string, spans: string[], token: string): string {
  let out = html;
  if (spans.length) {
    const re = new RegExp(`${token}(\\d+)${token}`, 'g');
    out = out.replace(re, (whole, idx: string) => {
      const span = spans[Number(idx)];
      return span === undefined ? escapeHtml(whole) : escapeHtml(span);
    });
  }
  // Marked separates blocks with newlines; content areas historically used
  // pre-wrap, so collapse those to avoid double spacing between blocks.
  return out.replace(/>\s*\n\s*</g, '><');
}

const MAX_QUOTE_DEPTH = 30;

function maxQuoteDepth(source: string): number {
  let max = 0;
  for (const line of source.split('\n')) {
    const m = /^\s*((?:>\s?)+)/.exec(line);
    if (!m) continue;
    const depth = (m[1]!.match(/>/g) ?? []).length;
    if (depth > max) max = depth;
  }
  return max;
}

function render(source: unknown, inline: boolean): string {
  const sourceText = String(source ?? '');
  // Pathologically nested blockquotes blow the parser stack; render such
  // input as inert escaped text instead.
  if (maxQuoteDepth(sourceText) > MAX_QUOTE_DEPTH) return escapeHtml(sourceText);
  const { text, spans, token } = hideMath(sourceText);
  try {
    const html = inline
      ? parser.parseInline(text, { async: false })
      : parser.parse(text, { async: false });
    return showMath(html, spans, token);
  } catch (e) {
    if (e instanceof RangeError) return escapeHtml(sourceText);
    throw e;
  }
}

/** Markdown (block + inline) to safe HTML, ready for KaTeX auto-render. */
export function markdown(source: unknown): string {
  return render(source, false);
}

/** Inline markdown only — for labels, list rows, and answer choices. */
export function markdownInline(source: unknown): string {
  return render(source, true);
}

export function renderMath(el: Element | null | undefined): void {
  if (!el || typeof window === 'undefined' || !window.renderMathInElement) return;
  try {
    window.renderMathInElement(el, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '$', right: '$', display: false },
      ],
      throwOnError: false,
      trust: false,
      strict: 'ignore',
      ignoredClasses: ['katex', 'no-math'],
    });
  } catch {
    // Rendering must never take the page down; KaTeX already falls back inline.
  }
}

export function debounce<A extends unknown[]>(
  fn: (...args: A) => void,
  ms = 150,
): ((...args: A) => void) & { cancel(): void } {
  let t: ReturnType<typeof setTimeout> | undefined;
  const wrapped = (...args: A) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
  wrapped.cancel = () => clearTimeout(t);
  return wrapped;
}
