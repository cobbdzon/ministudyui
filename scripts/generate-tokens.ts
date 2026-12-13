// Regenerate the color blocks in web/scss/tokens.scss from the default seed.
// Run with `bun run tokens`.
import path from 'node:path';
import { generatePalette } from '../web/theme-palette.js';
import { DEFAULT_SEED, TOKEN_GROUPS } from '../web/theme-shared.js';

const tokensPath = path.join(import.meta.dir, '..', 'web', 'scss', 'tokens.scss');
const palette = generatePalette(DEFAULT_SEED);

function blockFor(themePalette: Record<string, string>): string {
  const groups = TOKEN_GROUPS.map(
    (group) =>
      `  /* ${group.title} */\n` +
      group.tokens.map((t) => `  ${t}: ${themePalette[t]};`).join('\n') +
      '\n',
  );
  return `/* BEGIN GENERATED COLORS */\n${groups.join('\n')}  /* END GENERATED COLORS */`;
}

const source = await Bun.file(tokensPath).text();
const palettes = [palette.light, palette.dark];
let replaced = 0;
const output = source.replace(
  /\/\* BEGIN GENERATED COLORS \*\/[\s\S]*?\/\* END GENERATED COLORS \*\//g,
  () => {
    const themePalette = palettes[replaced];
    replaced += 1;
    if (!themePalette) throw new Error('generate-tokens: more marker blocks than themes');
    return blockFor(themePalette);
  },
);

if (replaced !== 2) {
  throw new Error(`generate-tokens: expected 2 generated blocks, replaced ${replaced}`);
}

await Bun.write(tokensPath, output);
const roles = TOKEN_GROUPS.reduce((n, g) => n + g.tokens.length, 0);
console.log(`[tokens] wrote ${roles} roles x 2 themes`);
