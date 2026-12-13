import {
  ALL_TOKENS, CACHE_KEY, CONTRAST_PAIRS, DEFAULT_SEED, THEME_KEY,
  contrastIssues as sharedContrastIssues, normalizeHex, parseCache, serializeCache,
  type ContrastIssue, type Palette, type PalettePair,
} from './theme-shared.js';

export type Theme = 'light' | 'dark';
export interface ThemeEngine { generatePalette(seed: string): PalettePair }

let activeSeed = DEFAULT_SEED;
let cached: PalettePair | null = null;
let custom = false;
let cacheLoaded = false;
let enginePromise: Promise<ThemeEngine> | null = null;

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode / quota: theming stays in-memory for the session.
  }
}

function storageRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore: in-memory state has already been reset.
  }
}

function ensureCacheLoaded(): void {
  if (cacheLoaded) return;
  cacheLoaded = true;
  const parsed = parseCache(storageGet(CACHE_KEY));
  if (parsed) {
    cached = { light: parsed.light, dark: parsed.dark };
    activeSeed = parsed.seed;
    custom = true;
  }
}

export function preferredTheme(): Theme {
  const saved = storageGet(THEME_KEY);
  if (saved === 'light' || saved === 'dark') return saved;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function applyPalette(map: Palette): void {
  const style = document.documentElement.style;
  for (const [key, value] of Object.entries(map)) {
    style.setProperty(key, value);
  }
}

function clearPalette(): void {
  const style = document.documentElement.style;
  for (const token of ALL_TOKENS) {
    style.removeProperty(token);
  }
}

function syncThemeColor(): void {
  const surface = getComputedStyle(document.documentElement)
    .getPropertyValue('--md-sys-color-surface')
    .trim();
  if (!surface) return;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', surface);
}

export function applyTheme(theme: Theme): void {
  ensureCacheLoaded();
  document.documentElement.dataset.theme = theme;
  storageSet(THEME_KEY, theme);
  if (cached) applyPalette(cached[theme]);
  else clearPalette();
  syncThemeColor();
}

export function getSeed(): string {
  ensureCacheLoaded();
  return activeSeed;
}

export function hasCustomPalette(): boolean {
  ensureCacheLoaded();
  return custom;
}

export function loadEngine(): Promise<ThemeEngine> {
  if (!enginePromise) {
    const url: string = new URL('/theme-engine.js', location.origin).href;
    enginePromise = import(url)
      .then((m) => m as ThemeEngine)
      .catch((err) => {
        enginePromise = null;
        throw err;
      });
  }
  return enginePromise;
}

function persist(): void {
  if (!cached) return;
  storageSet(CACHE_KEY, serializeCache(activeSeed, cached));
}

export async function setSeed(hex: string, opts?: { persist?: boolean }): Promise<PalettePair> {
  const seed = normalizeHex(hex);
  if (!seed) throw new Error('setSeed: invalid seed');
  const engine = await loadEngine();
  const pair = engine.generatePalette(seed);
  activeSeed = seed;
  cached = pair;
  custom = true;
  cacheLoaded = true;
  applyPalette(pair[currentTheme()]);
  syncThemeColor();
  if (opts?.persist) persist();
  return pair;
}

export function resetPalette(): void {
  activeSeed = DEFAULT_SEED;
  cached = null;
  custom = false;
  cacheLoaded = true;
  storageRemove(CACHE_KEY);
  clearPalette();
  syncThemeColor();
}

export function contrastIssues(theme?: Theme): ContrastIssue[] {
  ensureCacheLoaded();
  const active = theme ?? currentTheme();
  if (cached) return sharedContrastIssues(cached[active]);
  const styles = getComputedStyle(document.documentElement);
  const palette: Palette = {};
  for (const { fg, bg } of CONTRAST_PAIRS) {
    for (const token of [fg, bg]) {
      if (!(token in palette)) {
        const value = styles.getPropertyValue(token).trim();
        const normalized = normalizeHex(value);
        if (normalized) palette[token] = normalized;
      }
    }
  }
  return sharedContrastIssues(palette);
}
