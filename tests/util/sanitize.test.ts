import { describe, it, expect } from 'vitest';
import { sanitizeName } from '../../src/util/sanitize.js';

describe('sanitizeName', () => {
  const cases: Array<[string, string]> = [
    ['LINE SEPARATOR', '\u2028'],
    ['PARAGRAPH SEPARATOR', '\u2029'],
    ['NEL (C1)', '\u0085'],
    ['RLO bidi override', '\u202e'],
    ['bidi isolate', '\u2066'],
    ['zero-width space', '\u200b'],
    ['RLM', '\u200f'],
    ['BOM', '\ufeff'],
    ['newline', '\n'],
    ['NUL', '\u0000'],
    ['DEL', '\u007f'],
  ];
  for (const [name, ch] of cases) {
    it(`replaces ${name}`, () => {
      expect(sanitizeName(`a${ch}b`, 80)).toBe('a b');
    });
  }

  it('truncates to max', () => {
    expect(sanitizeName('x'.repeat(200), 80)).toHaveLength(80);
  });

  it('never leaves a lone high surrogate at the cut', () => {
    const out = sanitizeName('😀'.repeat(50), 81);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(out)).toBe(false);
    expect(out.length).toBeLessThanOrEqual(81);
  });
});
