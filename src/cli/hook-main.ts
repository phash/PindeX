#!/usr/bin/env node
/**
 * Lean entry for the Claude Code PreToolUse hook. Imports only what the hook needs (no Indexer /
 * CLI graph) to keep per-call startup low. The matcher includes Bash, so this runs on every shell
 * command: a cheap text pre-check skips loading `hook.js` (and the native better-sqlite3 binding)
 * for commands the hook can never act on. Always exits 0 and never prints errors.
 */

/** Commands the hook handles (whole-file readers and identifier searches), as the first word. */
const BASH_CANDIDATE = /^\s*(?:cat|bat|less|more|nl|grep|rg|git\s+grep)\s/;

/** True when the hook may produce output for this input; false = definitely nothing to do. */
export function mayHandle(stdin: string): boolean {
  try {
    const input = JSON.parse(stdin) as { tool_name?: unknown; tool_input?: { command?: unknown } };
    if (input.tool_name === 'Read' || input.tool_name === 'Grep') return true;
    if (input.tool_name !== 'Bash') return false;
    const cmd = input.tool_input?.command;
    return typeof cmd === 'string' && BASH_CANDIDATE.test(cmd);
  } catch {
    return false;
  }
}

/** Routes by argv: `session-start` → project-map hook, otherwise the PreToolUse hook. Never throws. */
export async function dispatchHook(argv: string[], stdin: string, env: NodeJS.ProcessEnv): Promise<string> {
  try {
    if (argv[2] === 'session-start') {
      const { runSessionStartHook } = await import('./project-map.js');
      return runSessionStartHook({ stdin, env });
    }
    if (mayHandle(stdin)) {
      const { runPreToolUseHook } = await import('./hook.js');
      return runPreToolUseHook({ stdin, env });
    }
  } catch {
    /* fail open */
  }
  return '';
}

async function main(): Promise<void> {
  let out = '';
  try {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    out = await dispatchHook(process.argv, Buffer.concat(chunks).toString('utf-8'), process.env);
  } catch {
    out = '';
  }
  process.stdout.write(out, () => process.exit(0));
}

// Only run as a script (tests import `mayHandle`).
if (process.argv[1] && /hook-main\.(js|ts)$/.test(process.argv[1])) void main();
