/** Control chars, C1, zero-width/bidi marks, line/paragraph separators, bidi overrides/isolates, BOM. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** Drops a trailing lone high surrogate (left by a UTF-16 cut). */
export function stripTrailingHighSurrogate(s: string): string {
  return s.replace(/[\ud800-\udbff]$/, '');
}

/** Replaces unsafe chars with spaces (no length cap). */
export function stripUnsafe(s: string): string {
  return s.replace(UNSAFE, ' ');
}

/** Replaces unsafe chars with spaces and truncates to `max` without splitting a surrogate pair. */
export function sanitizeName(s: string, max: number): string {
  return stripTrailingHighSurrogate(stripUnsafe(s).slice(0, max));
}
