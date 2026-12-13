import { describe, expect, test } from 'bun:test';
import { generatePalette } from '../web/theme-palette.js';
import { CONTRAST_PAIRS, contrastRatio } from '../web/theme-shared.js';

const SEEDS = ['#1D6F6F', '#FF0000', '#FFFF00', '#0000FF', '#808080', '#F5F5F5', '#111111', '#C0B000'];

describe('generated palettes meet contrast minimums', () => {
  test('every contrast pair is at least 4.5:1 for extreme seeds in both themes', () => {
    const failures: string[] = [];
    for (const seed of SEEDS) {
      const palette = generatePalette(seed);
      for (const theme of ['light', 'dark'] as const) {
        for (const { pair, fg, bg } of CONTRAST_PAIRS) {
          const ratio = contrastRatio(palette[theme][fg], palette[theme][bg]);
          if (ratio < 4.5) failures.push(`${seed} ${theme} ${pair}: ${ratio.toFixed(2)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});
