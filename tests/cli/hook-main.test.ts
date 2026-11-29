import { describe, it, expect } from 'vitest';
import { mayHandle } from '../../src/cli/hook-main.js';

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
