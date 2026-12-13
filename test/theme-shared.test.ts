import { describe, expect, test } from 'bun:test';
import {
  ALL_TOKENS, CONTRAST_PAIRS, contrastIssues, contrastRatio, normalizeHex,
  parseCache, serializeCache, type Palette,
} from '../web/theme-shared.js';

function fullPalette(value: string): Palette {
  return Object.fromEntries(ALL_TOKENS.map((token) => [token, value]));
}

describe('normalizeHex', () => {
  test('expands shorthand, accepts a missing #, and trims', () => {
    expect(normalizeHex('#abc')).toBe('#AABBCC');
    expect(normalizeHex('abc')).toBe('#AABBCC');
    expect(normalizeHex('  #a1b2c3  ')).toBe('#A1B2C3');
    expect(normalizeHex('#1D6F6F')).toBe('#1D6F6F');
  });

  test('rejects alpha forms and non-hex input', () => {
    expect(normalizeHex('#abcd')).toBeNull();
    expect(normalizeHex('#aabbccdd')).toBeNull();
    expect(normalizeHex('#GGGGGG')).toBeNull();
    expect(normalizeHex('')).toBeNull();
    expect(normalizeHex('#12345')).toBeNull();
  });
});

describe('contrastRatio', () => {
  test('black on white is 21 and a color against itself is 1', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(contrastRatio('#FFFFFF', '#000000')).toBeCloseTo(21, 5);
    expect(contrastRatio('#1D6F6F', '#1D6F6F')).toBe(1);
  });
});

describe('contrastIssues', () => {
  test('flags pairs below the minimum and passes clean pairs', () => {
    const flat = fullPalette('#FFFFFF');
    expect(contrastIssues(flat)).toHaveLength(CONTRAST_PAIRS.length);

    const clean = fullPalette('#FFFFFF');
    for (const { fg } of CONTRAST_PAIRS) clean[fg] = '#000000';
    expect(contrastIssues(clean)).toEqual([]);
  });
});

describe('parseCache', () => {
  const pair = { light: fullPalette('#FFFFFF'), dark: fullPalette('#000000') };

  test('round-trips a serialized cache', () => {
    const parsed = parseCache(serializeCache('#1d6f6f', pair));
    expect(parsed).toEqual({ seed: '#1D6F6F', light: pair.light, dark: pair.dark });
  });

  test('rejects version mismatches, bad hex, missing roles, and extra keys', () => {
    const good = JSON.parse(serializeCache('#1D6F6F', pair));

    expect(parseCache(JSON.stringify({ ...good, version: 99 }))).toBeNull();
    expect(parseCache(JSON.stringify({ ...good, mcuVersion: '0.3.0' }))).toBeNull();

    const badHex = JSON.parse(serializeCache('#1D6F6F', pair));
    badHex.light['--md-sys-color-primary'] = 'red';
    expect(parseCache(JSON.stringify(badHex))).toBeNull();

    const missing = JSON.parse(serializeCache('#1D6F6F', pair));
    delete missing.dark['--md-sys-color-surface'];
    expect(parseCache(JSON.stringify(missing))).toBeNull();

    const extra = JSON.parse(serializeCache('#1D6F6F', pair));
    extra.light['--md-sys-color-bogus'] = '#FFFFFF';
    expect(parseCache(JSON.stringify(extra))).toBeNull();

    expect(parseCache('not json')).toBeNull();
    expect(parseCache(null)).toBeNull();
  });
});
