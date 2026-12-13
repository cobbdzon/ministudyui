import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { generatePalette } from '../web/theme-palette.js';
import { DEFAULT_SEED, type Palette } from '../web/theme-shared.js';

function parseBlocks(source: string): Palette[] {
  const blocks = [...source.matchAll(/\/\* BEGIN GENERATED COLORS \*\/([\s\S]*?)\/\* END GENERATED COLORS \*\//g)];
  return blocks.map((block) => {
    const palette: Palette = {};
    for (const m of block[1].matchAll(/(--md-sys-color-[a-z0-9-]+):\s*(#[0-9A-F]{6});/g)) {
      palette[m[1]] = m[2];
    }
    return palette;
  });
}

describe('static tokens parity', () => {
  test('tokens.scss equals the generated default palette for every role', () => {
    const source = readFileSync('web/scss/tokens.scss', 'utf8');
    const blocks = parseBlocks(source);
    expect(blocks).toHaveLength(2);

    const expected = generatePalette(DEFAULT_SEED);
    expect(blocks[0]).toEqual(expected.light);
    expect(blocks[1]).toEqual(expected.dark);
    expect(Object.keys(blocks[0])).toHaveLength(57);
    expect(Object.keys(blocks[1])).toHaveLength(57);
  });
});
