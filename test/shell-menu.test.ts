import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { shellMenu, visibleShellMenu } from '../web/shell-menu.js';

describe('shared shell menu', () => {
  test('defines every account action and filters admin-only rows', () => {
    const items = shellMenu('light');
    const accountIds = items.filter((item) => item.group !== 'app').map((item) => item.id);
    expect(accountIds).toEqual(['passphrase', 'export', 'admin', 'lock']);
    expect(accountIds).not.toContain('agent');
    expect(items.find((item) => item.id === 'admin')?.adminOnly).toBe(true);

    const member = visibleShellMenu(items, false);
    expect(member.map((item) => item.id)).not.toContain('admin');
    expect(member.filter((item) => item.group !== 'app').map((item) => item.id))
      .toEqual(['passphrase', 'export', 'lock']);

    const admin = visibleShellMenu(items, true);
    expect(admin.map((item) => item.id)).toContain('admin');
  });

  test('the popover and the sheet both render from the shared definition', () => {
    const app = readFileSync('web/app.ts', 'utf8');
    const popover = app.slice(app.indexOf('function accountMenuItem'), app.indexOf('function openAccountMenu'));
    const sheet = app.slice(app.indexOf('function sheetRow'), app.indexOf('/* ---------- Account controls'));
    expect(popover).toMatch(/visibleShellMenu\(shellMenu\(/);
    expect(popover).toMatch(/accountMenuItem\(/);
    expect(sheet).toMatch(/visibleShellMenu\(shellMenu\(/);
    expect(sheet).toMatch(/sheetRow\(/);
  });

  test('the new shell icons exist in the vendored icon set', () => {
    const icons = readFileSync('web/icons.ts', 'utf8');
    for (const name of ['lock', 'key', 'shield', 'palette', 'warning']) {
      expect(icons).toContain(`"${name}":`);
    }
  });

  test('accent color lives in the app group with the palette icon', () => {
    const items = shellMenu('light');
    const accent = items.find((item) => item.id === 'accent');
    expect(accent?.group).toBe('app');
    expect(accent?.icon).toBe('palette');
    expect(accent?.handler).toBe('accent');

    const appIds = items.filter((item) => item.group === 'app').map((item) => item.id);
    expect(appIds.indexOf('accent')).toBeLessThan(appIds.indexOf('shortcuts'));
  });

  test('the rail accent button and its dialog are wired in app.ts', () => {
    const app = readFileSync('web/app.ts', 'utf8');
    expect(app).toContain('id="accent"');
    expect(app).toContain('openAccentDialog');
  });
});
