// MCU-free, DOM-free contract shared by the browser engine, the static
// token generator, and tests. No material-color-utilities imports here.
export const DEFAULT_SEED = '#1D6F6F';
export const HEX_RE = /^#[0-9A-F]{6}$/;
export const CACHE_KEY = 'ministudy.palette.v1';
export const THEME_KEY = 'ministudy.theme';
export const CACHE_VERSION = 1;
export const MCU_VERSION = '0.4.0';
export const CONTRAST_MIN = 4.5;
export type Theme = 'light' | 'dark';
export type Palette = Record<string, string>;
export type PalettePair = { light: Palette; dark: Palette };
export interface ContrastIssue { pair: string; ratio: number }

export const TOKEN_GROUPS: ReadonlyArray<{ title: string; tokens: readonly string[] }> = [
  { title: 'Primary', tokens: [
    '--md-sys-color-primary', '--md-sys-color-on-primary',
    '--md-sys-color-primary-container', '--md-sys-color-on-primary-container',
    '--md-sys-color-primary-fixed', '--md-sys-color-primary-fixed-dim',
    '--md-sys-color-on-primary-fixed', '--md-sys-color-on-primary-fixed-variant',
  ]},
  { title: 'Secondary', tokens: [
    '--md-sys-color-secondary', '--md-sys-color-on-secondary',
    '--md-sys-color-secondary-container', '--md-sys-color-on-secondary-container',
    '--md-sys-color-secondary-fixed', '--md-sys-color-secondary-fixed-dim',
    '--md-sys-color-on-secondary-fixed', '--md-sys-color-on-secondary-fixed-variant',
  ]},
  { title: 'Tertiary', tokens: [
    '--md-sys-color-tertiary', '--md-sys-color-on-tertiary',
    '--md-sys-color-tertiary-container', '--md-sys-color-on-tertiary-container',
    '--md-sys-color-tertiary-fixed', '--md-sys-color-tertiary-fixed-dim',
    '--md-sys-color-on-tertiary-fixed', '--md-sys-color-on-tertiary-fixed-variant',
  ]},
  { title: 'Error', tokens: [
    '--md-sys-color-error', '--md-sys-color-on-error',
    '--md-sys-color-error-container', '--md-sys-color-on-error-container',
  ]},
  { title: 'Custom semantic roles', tokens: [
    '--md-sys-color-success', '--md-sys-color-on-success',
    '--md-sys-color-success-container', '--md-sys-color-on-success-container',
    '--md-sys-color-warning', '--md-sys-color-on-warning',
    '--md-sys-color-warning-container', '--md-sys-color-on-warning-container',
  ]},
  { title: 'Surfaces', tokens: [
    '--md-sys-color-background', '--md-sys-color-on-background',
    '--md-sys-color-surface', '--md-sys-color-on-surface',
    '--md-sys-color-surface-variant', '--md-sys-color-on-surface-variant',
    '--md-sys-color-surface-dim', '--md-sys-color-surface-bright',
    '--md-sys-color-surface-container-lowest', '--md-sys-color-surface-container-low',
    '--md-sys-color-surface-container', '--md-sys-color-surface-container-high',
    '--md-sys-color-surface-container-highest',
    '--md-sys-color-outline', '--md-sys-color-outline-variant',
    '--md-sys-color-inverse-surface', '--md-sys-color-inverse-on-surface',
    '--md-sys-color-inverse-primary',
    '--md-sys-color-surface-tint', '--md-sys-color-scrim', '--md-sys-color-shadow',
  ]},
];

export const ALL_TOKENS = TOKEN_GROUPS.flatMap((g) => g.tokens);

// MCU roles only. success/warning are generated separately and live in
// TOKEN_GROUPS/ALL_TOKENS alongside these.
export const MCU_TOKEN_TO_ROLE: Readonly<Record<string, string>> = {
  '--md-sys-color-primary': 'primary',
  '--md-sys-color-on-primary': 'onPrimary',
  '--md-sys-color-primary-container': 'primaryContainer',
  '--md-sys-color-on-primary-container': 'onPrimaryContainer',
  '--md-sys-color-primary-fixed': 'primaryFixed',
  '--md-sys-color-primary-fixed-dim': 'primaryFixedDim',
  '--md-sys-color-on-primary-fixed': 'onPrimaryFixed',
  '--md-sys-color-on-primary-fixed-variant': 'onPrimaryFixedVariant',
  '--md-sys-color-secondary': 'secondary',
  '--md-sys-color-on-secondary': 'onSecondary',
  '--md-sys-color-secondary-container': 'secondaryContainer',
  '--md-sys-color-on-secondary-container': 'onSecondaryContainer',
  '--md-sys-color-secondary-fixed': 'secondaryFixed',
  '--md-sys-color-secondary-fixed-dim': 'secondaryFixedDim',
  '--md-sys-color-on-secondary-fixed': 'onSecondaryFixed',
  '--md-sys-color-on-secondary-fixed-variant': 'onSecondaryFixedVariant',
  '--md-sys-color-tertiary': 'tertiary',
  '--md-sys-color-on-tertiary': 'onTertiary',
  '--md-sys-color-tertiary-container': 'tertiaryContainer',
  '--md-sys-color-on-tertiary-container': 'onTertiaryContainer',
  '--md-sys-color-tertiary-fixed': 'tertiaryFixed',
  '--md-sys-color-tertiary-fixed-dim': 'tertiaryFixedDim',
  '--md-sys-color-on-tertiary-fixed': 'onTertiaryFixed',
  '--md-sys-color-on-tertiary-fixed-variant': 'onTertiaryFixedVariant',
  '--md-sys-color-error': 'error',
  '--md-sys-color-on-error': 'onError',
  '--md-sys-color-error-container': 'errorContainer',
  '--md-sys-color-on-error-container': 'onErrorContainer',
  '--md-sys-color-background': 'background',
  '--md-sys-color-on-background': 'onBackground',
  '--md-sys-color-surface': 'surface',
  '--md-sys-color-on-surface': 'onSurface',
  '--md-sys-color-surface-variant': 'surfaceVariant',
  '--md-sys-color-on-surface-variant': 'onSurfaceVariant',
  '--md-sys-color-surface-dim': 'surfaceDim',
  '--md-sys-color-surface-bright': 'surfaceBright',
  '--md-sys-color-surface-container-lowest': 'surfaceContainerLowest',
  '--md-sys-color-surface-container-low': 'surfaceContainerLow',
  '--md-sys-color-surface-container': 'surfaceContainer',
  '--md-sys-color-surface-container-high': 'surfaceContainerHigh',
  '--md-sys-color-surface-container-highest': 'surfaceContainerHighest',
  '--md-sys-color-outline': 'outline',
  '--md-sys-color-outline-variant': 'outlineVariant',
  '--md-sys-color-inverse-surface': 'inverseSurface',
  '--md-sys-color-inverse-on-surface': 'inverseOnSurface',
  '--md-sys-color-inverse-primary': 'inversePrimary',
  '--md-sys-color-surface-tint': 'surfaceTint',
  '--md-sys-color-scrim': 'scrim',
  '--md-sys-color-shadow': 'shadow',
};

export function normalizeHex(input: string): string | null {
  if (typeof input !== 'string') return null;
  let value = input.trim();
  if (value.startsWith('#')) value = value.slice(1);
  if (value.length === 3) {
    if (!/^[0-9a-fA-F]{3}$/.test(value)) return null;
    value = value.split('').map((c) => c + c).join('');
  }
  if (!/^[0-9a-fA-F]{6}$/.test(value)) return null;
  return `#${value.toUpperCase()}`;
}

function luminance(hex: string): number {
  const channel = (start: number): number => {
    const cs = parseInt(hex.slice(start, start + 2), 16) / 255;
    return cs <= 0.03928 ? cs / 12.92 : Math.pow((cs + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

export function contrastRatio(a: string, b: string): number {
  const na = normalizeHex(a);
  const nb = normalizeHex(b);
  if (!na || !nb) return 1;
  const la = luminance(na);
  const lb = luminance(nb);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

export const CONTRAST_PAIRS: ReadonlyArray<{ pair: string; fg: string; bg: string }> = [
  { pair: 'primary', fg: '--md-sys-color-on-primary', bg: '--md-sys-color-primary' },
  { pair: 'primary container', fg: '--md-sys-color-on-primary-container', bg: '--md-sys-color-primary-container' },
  { pair: 'secondary container', fg: '--md-sys-color-on-secondary-container', bg: '--md-sys-color-secondary-container' },
  { pair: 'tertiary container', fg: '--md-sys-color-on-tertiary-container', bg: '--md-sys-color-tertiary-container' },
  { pair: 'error container', fg: '--md-sys-color-on-error-container', bg: '--md-sys-color-error-container' },
  { pair: 'success container', fg: '--md-sys-color-on-success-container', bg: '--md-sys-color-success-container' },
  { pair: 'warning container', fg: '--md-sys-color-on-warning-container', bg: '--md-sys-color-warning-container' },
  { pair: 'surface', fg: '--md-sys-color-on-surface', bg: '--md-sys-color-surface' },
  { pair: 'surface variant', fg: '--md-sys-color-on-surface-variant', bg: '--md-sys-color-surface-container' },
];

export function contrastIssues(palette: Palette, min = CONTRAST_MIN): ContrastIssue[] {
  const issues: ContrastIssue[] = [];
  for (const { pair, fg, bg } of CONTRAST_PAIRS) {
    const fgValue = palette[fg];
    const bgValue = palette[bg];
    if (!fgValue || !bgValue) continue;
    const ratio = contrastRatio(fgValue, bgValue);
    if (ratio < min) issues.push({ pair, ratio });
  }
  return issues;
}

function validPalette(raw: unknown): Palette | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const map = raw as Record<string, unknown>;
  const keys = Object.keys(map);
  if (keys.length !== ALL_TOKENS.length) return null;
  const allowed = new Set(ALL_TOKENS);
  const out: Palette = {};
  for (const key of keys) {
    if (!allowed.has(key)) return null;
    const value = map[key];
    if (typeof value !== 'string' || !HEX_RE.test(value)) return null;
    out[key] = value;
  }
  for (const token of ALL_TOKENS) {
    if (!(token in out)) return null;
  }
  return out;
}

export function parseCache(raw: string | null): { seed: string; light: Palette; dark: Palette } | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== CACHE_VERSION) return null;
  if (record.mcuVersion !== MCU_VERSION) return null;
  if (typeof record.seed !== 'string') return null;
  const seed = normalizeHex(record.seed);
  if (!seed) return null;
  const light = validPalette(record.light);
  const dark = validPalette(record.dark);
  if (!light || !dark) return null;
  const lightKeys = new Set(Object.keys(light));
  for (const key of Object.keys(dark)) {
    if (!lightKeys.has(key)) return null;
  }
  return { seed, light, dark };
}

export function serializeCache(seed: string, palette: PalettePair): string {
  return JSON.stringify({
    version: CACHE_VERSION,
    mcuVersion: MCU_VERSION,
    seed: normalizeHex(seed) ?? seed,
    light: palette.light,
    dark: palette.dark,
  });
}
