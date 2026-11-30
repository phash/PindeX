import { describe, it, expect } from 'vitest';
import { mayHandle, dispatchHook } from '../../src/cli/hook-main.js';

const input = (tool_name: string, tool_input: object): string => JSON.stringify({ tool_name, tool_input });

describe('hook-main mayHandle (cheap pre-check before loading the DB)', () => {
  it('accepts Read and Grep', () => {
    expect(mayHandle(input('Read', { file_path: 'a.ts' }))).toBe(true);
    expect(mayHandle(input('Grep', { pattern: 'foo' }))).toBe(true);
  });

  it.each(['cat src/a.ts', 'bat a.ts', 'less a.ts', 'more a.ts', 'nl a.ts', 'grep -rn foo .', 'rg foo', 'git grep foo'])(
    'accepts Bash candidate %s',
    (command) => expect(mayHandle(input('Bash', { command }))).toBe(true),
  );

  it.each(['npm test', 'ls -la', 'git status', 'catalog x', 'echo cat a.ts', ''])('skips Bash %j', (command) => {
    expect(mayHandle(input('Bash', { command }))).toBe(false);
  });

  it('skips other tools and invalid JSON', () => {
    expect(mayHandle(input('Glob', { pattern: '*.ts' }))).toBe(false);
    expect(mayHandle('not json')).toBe(false);
  });
});

describe('hook-main dispatchHook', () => {
  it('session-start argument routes to runSessionStartHook (resume source -> empty)', async () => {
    expect(await dispatchHook(['node', 'hook-main.js', 'session-start'], '{"source":"resume"}', {})).toBe('');
  });

  it('session-start honours PINDEX_SESSION_MAP=false', async () => {
    const out = await dispatchHook(['node', 'hook-main.js', 'session-start'], '{"source":"startup"}', { PINDEX_SESSION_MAP: 'false' });
    expect(out).toBe('');
  });

  it('without argument keeps the PreToolUse path (uninteresting input -> empty)', async () => {
    expect(await dispatchHook(['node', 'hook-main.js'], input('Glob', { pattern: '*.ts' }), {})).toBe('');
  });
});
