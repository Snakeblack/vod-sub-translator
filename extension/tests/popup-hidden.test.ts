// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Popup stylesheet', () => {
  it('keeps [hidden] elements hidden even when a class sets display', () => {
    const html = readFileSync(resolve(__dirname, '../src/popup/index.html'), 'utf-8');
    const css = readFileSync(resolve(__dirname, '../src/popup/styles.css'), 'utf-8');
    document.documentElement.innerHTML = html;
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    const errorRow = document.getElementById('last-error-row') as HTMLElement;
    expect(errorRow.hidden).toBe(true);
    expect(getComputedStyle(errorRow).display).toBe('none');

    errorRow.hidden = false;
    expect(getComputedStyle(errorRow).display).toBe('flex');
  });
});
