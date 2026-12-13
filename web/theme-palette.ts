import {
  Hct, SchemeTonalSpot, TonalPalette, argbFromHex, hexFromArgb,
} from '@material/material-color-utilities';
import {
  MCU_TOKEN_TO_ROLE, normalizeHex, type Palette, type PalettePair,
} from './theme-shared.js';

const SUCCESS = TonalPalette.fromInt(0xFF36693E);
const WARNING = TonalPalette.fromInt(0xFF825500);

type RoleFn = (scheme: SchemeTonalSpot) => { getArgb(scheme: SchemeTonalSpot): number } | undefined;

export function generatePalette(seedInput: string): PalettePair {
  const seed = normalizeHex(seedInput);
  if (!seed) throw new Error('generatePalette: invalid seed');
  const hct = Hct.fromInt(argbFromHex(seed));
  const light = build(hct, false);
  const dark = build(hct, true);
  return { light, dark };
}

function build(hct: Hct, isDark: boolean): Palette {
  const scheme = new SchemeTonalSpot(hct, isDark, 0.0, '2021');
  const map: Palette = {};
  const colors = scheme.colors as unknown as Record<string, RoleFn | undefined>;
  for (const [token, role] of Object.entries(MCU_TOKEN_TO_ROLE)) {
    const color = colors[role]?.(scheme);
    if (!color) throw new Error(`MCU role ${role} is undefined`);
    map[token] = hexFromArgb(color.getArgb(scheme)).toUpperCase();
  }
  applySemantic(map, 'success', SUCCESS, isDark);
  applySemantic(map, 'warning', WARNING, isDark);
  return map;
}

function applySemantic(map: Palette, name: string, palette: TonalPalette, isDark: boolean): void {
  const tones = isDark
    ? { color: 80, on: 20, container: 30, onContainer: 90 }
    : { color: 40, on: 100, container: 90, onContainer: 10 };
  const hex = (tone: number): string => hexFromArgb(palette.tone(tone)).toUpperCase();
  map[`--md-sys-color-${name}`] = hex(tones.color);
  map[`--md-sys-color-on-${name}`] = hex(tones.on);
  map[`--md-sys-color-${name}-container`] = hex(tones.container);
  map[`--md-sys-color-on-${name}-container`] = hex(tones.onContainer);
}
