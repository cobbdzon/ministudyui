import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const HEX_LITERAL = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
const EXCLUDED_DIRS = new Set(['katex', 'css', 'fonts']);

function collect(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry)) out.push(...collect(full));
    } else if (/\.(ts|js|scss)$/.test(entry) || entry === 'index.html') {
      out.push(full);
    }
  }
  return out;
}

function allowedStripped(file: string, source: string): string {
  if (file === path.join('web', 'scss', 'tokens.scss')) return '';
  let text = source;
  // The default seed and the initial theme-color meta are the only allowed
  // hex literals outside the generated tokens.
  text = text.replace(/DEFAULT_SEED = '#[0-9A-Fa-f]{6}'/, "DEFAULT_SEED = ''");
  text = text.replace(/<meta name="theme-color" content="#[0-9A-Fa-f]{6}">/, '<meta name="theme-color" content="">');
  return text;
}

describe('hex guard', () => {
  test('no hex/rgb()/hsl() literals outside the generated tokens allowlist', () => {
    const violations: string[] = [];
    for (const file of collect('web')) {
      if (file === path.join('web', 'theme-engine.js')) continue;
      const text = allowedStripped(file, readFileSync(file, 'utf8'));
      const match = text.match(HEX_LITERAL);
      if (match) violations.push(`${file}: ${match[0]}`);
    }
    expect(violations).toEqual([]);
  });

  test('the boot script, theme module, and app pass the guard directly', () => {
    for (const file of ['web/theme-init.js', 'web/theme.ts', 'web/app.ts']) {
      expect(readFileSync(file, 'utf8').match(HEX_LITERAL)).toBeNull();
    }
  });
});
