#!/usr/bin/env node
/** CLI entry point: pindex <command> [options] */

import { existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSetup } from './setup.js';
import { isDaemonRunning, stopDaemon, getDaemonPid } from './daemon.js';
import { openDatabase } from '../db/database.js';
import { runMigrations } from '../db/migrations.js';
import { Indexer } from '../indexer/index.js';
import {
  getProjectIndexPath,
  getProjectsDir,
  GlobalRegistry,
  RegistryCorruptError,
  RegistryLockError,
  findProjectRoot,
  hashProjectPath,
  GUI_DEFAULT_PORT,
} from './project-detector.js';
import { nodeScriptCommand } from './mcp-json.js';
import { initProject, injectClaudeMdSection, injectClaudeSettings, removeClaudeMdSection, removeClaudeSettings, removeMcpJson, writeMcpJson, injectGitignore } from './init.js';
import { federateAdd, federateRemove, federateList } from './federate.js';
import Database from 'better-sqlite3';

const BREAK_EVEN_FILES = 40;
const BREAK_EVEN_AVG_LINES = 150;

/** Reads the project DB and logs an index-worthwhile recommendation. No-ops if DB is missing or empty. */
function showRecommendation(dbPath: string): void {
  if (!existsSync(dbPath)) return;
  let db: InstanceType<typeof Database> | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const files = (db.prepare('SELECT COUNT(*) as cnt FROM files').get() as { cnt: number }).cnt;
    if (files === 0) return;
    const tokens = (db.prepare('SELECT COALESCE(SUM(raw_token_estimate), 0) as total FROM files').get() as { total: number }).total;
    const avgLines = Math.round((tokens / files) * 4 / 50);
    const worthwhile = files >= BREAK_EVEN_FILES || avgLines >= BREAK_EVEN_AVG_LINES;
    if (worthwhile) {
      console.log(`  ✓ Index worthwhile: ${files} files, avg ~${avgLines} lines/file`);
    } else {
      console.log(`  ⚠ Small project (${files} files, avg ~${avgLines} lines/file) — index overhead may exceed savings`);
      console.log(`    Break-even: ${BREAK_EVEN_FILES}+ files or ${BREAK_EVEN_AVG_LINES}+ avg lines/file`);
    }
  } catch { /* ignore read errors */ } finally {
    db?.close();
  }
}

const [, , command, ...args] = process.argv;

async function main(): Promise<void> {
  switch (command) {
    // ── Default: no args → smart init for current project
    case undefined:
    case 'init':
      await initProject(process.cwd());
      showRecommendation(getProjectIndexPath(findProjectRoot(process.cwd())));
      break;

    case 'setup':
      await runSetup();
      break;

    case 'reinit': {
      const projectRoot = findProjectRoot(process.cwd());
      const force = args.includes('--force');
      const mdResult = injectClaudeMdSection(projectRoot, { force });
      const hkResult = injectClaudeSettings(projectRoot, { force });
      const mdLabel =
        mdResult === 'created' ? 'CLAUDE.md created' :
        mdResult === 'added'   ? 'PindeX section added' :
        mdResult === 'updated' ? 'PindeX section updated' :
                                 'CLAUDE.md already present (use --force to update)';
      const hkLabel =
        hkResult === 'created' ? 'hooks created' :
        hkResult === 'added'   ? 'hook added' :
                                 'hooks already present (use --force to update)';
      console.log(`\n  ${mdLabel} · ${hkLabel}\n  ${projectRoot}\n`);
      break;
    }

    case 'start': {
      const projectRoot = findProjectRoot(process.cwd());
      const hash = hashProjectPath(projectRoot);
      if (isDaemonRunning(hash)) {
        console.log('pindex is already running for this project.');
      } else {
        console.log('Use `pindex` (no args) to set up this project, then open Claude Code.');
        console.log('The pindex-server is started automatically by Claude Code via .mcp.json.');
      }
      break;
    }

    case 'stop': {
      const projectRoot = findProjectRoot(process.cwd());
      await stopDaemon(hashProjectPath(projectRoot));
      break;
    }

    case 'restart': {
      const projectRoot = findProjectRoot(process.cwd());
      const hash = hashProjectPath(projectRoot);
      await stopDaemon(hash);
      console.log('Stopped. Open Claude Code to restart pindex-server via .mcp.json.');
      break;
    }

    case 'status': {
      const registry = new GlobalRegistry();
      const projects = registry.list();
      if (projects.length === 0) {
        console.log('No projects registered. Run `pindex` in a project directory.');
        break;
      }
      console.log(`\n  ${projects.length} registered project(s):\n`);
      for (const p of projects) {
        const pid = getDaemonPid(p.hash);
        const status = pid ? `running (PID ${pid})` : 'idle';
        const federated = p.federatedRepos.length > 0
          ? `  + ${p.federatedRepos.length} federated repo(s)`
          : '';
        console.log(`  [${status}]  ${p.name}${federated}`);
        console.log(`           ${p.path}`);
        console.log(`           port: ${p.monitoringPort}  index: ${p.path}/.pindex/`);
        showRecommendation(getProjectIndexPath(p.path));
        console.log();
      }
      break;
    }

    case 'index': {
      const force = args.includes('--force');
      const targetPath = args.find(a => !a.startsWith('--')) ?? process.cwd();
      console.log(`Indexing: ${targetPath}`);

      const dbPath = getProjectIndexPath(targetPath);
      const db = openDatabase(dbPath);
      try {
        runMigrations(db);

        const languages = process.env.LANGUAGES?.split(',').map((l) => l.trim()).filter(Boolean);
        const indexer = new Indexer({ db, projectRoot: targetPath, languages });
        try {
          const result = await indexer.indexAll({ force });
          await indexer.resolveDependencies();

          console.log(`Done: ${result.indexed} indexed, ${result.updated} updated, ${result.skipped} skipped`);
          if (result.errors.length > 0) {
            console.error(`Errors: ${result.errors.join(', ')}`);
          }
        } finally {
          await indexer.closePool();
        }
      } finally {
        db.close();
      }
      break;
    }

    case 'list': {
      const registry = new GlobalRegistry();
      const projects = registry.list();
      if (projects.length === 0) {
        console.log('No projects registered yet.');
      } else {
        for (const p of projects) {
          const fedStr = p.federatedRepos.length > 0
            ? ` [+${p.federatedRepos.length} federated]`
            : '';
          console.log(`  ${p.name}${fedStr}  —  ${p.path}`);
        }
      }
      break;
    }

    case 'add': {
      if (!args[0]) {
        console.error('Usage: pindex add <path-to-repo>');
        process.exit(1);
      }
      await federateAdd(process.cwd(), args[0], { autoRegister: true });
      break;
    }

    case 'remove': {
      if (!args[0]) {
        // Remove the current project: unregister + clean up all PindeX artifacts
        const projectRoot = findProjectRoot(process.cwd());
        const registry = new GlobalRegistry();
        await stopDaemon(hashProjectPath(projectRoot));
        registry.remove(projectRoot);

        const mdResult  = removeClaudeMdSection(projectRoot);
        const hkResult  = removeClaudeSettings(projectRoot);
        const mcpResult = removeMcpJson(projectRoot);

        console.log(`\n  ✓ Removed from registry: ${projectRoot}`);
        console.log(`  CLAUDE.md  : ${mdResult === 'removed' ? 'PindeX section removed' : mdResult === 'not_found' ? 'no section found' : 'file not found'}`);
        console.log(`  Hooks      : ${hkResult === 'removed' ? 'hook removed' : hkResult === 'not_found' ? 'no hook found' : 'file not found'}`);
        console.log(`  .mcp.json  : ${mcpResult === 'removed' ? 'deleted' : 'not found'}\n`);
        console.log('  Index data (.pindex/ in project folder) kept — delete manually if desired.\n');
      } else {
        // Remove a federated repo link
        await federateRemove(process.cwd(), args[0]);
      }
      break;
    }

    case 'gui':
    case 'monitor': {
      const net = await import('node:net');
      const port = parseInt(process.env.GUI_PORT ?? String(GUI_DEFAULT_PORT), 10);
      const noOpen = args.includes('--no-open');

      // Check if pindex-gui is already running
      const isRunning = await new Promise<boolean>((resolve) => {
        const s = net.createConnection(port, 'localhost');
        s.on('connect', () => { s.destroy(); resolve(true); });
        s.on('error', () => resolve(false));
      });

      // Hook mode (SessionStart): already running -> nothing to do, stay silent.
      if (isRunning && noOpen) break;

      if (!isRunning) {
        const registry = new GlobalRegistry();
        if (registry.list().length === 0) {
          if (!noOpen) console.log('No projects registered. Run `pindex` in a project first.');
          break;
        }
        const { spawn } = await import('node:child_process');
        // Absolute node + script (no PATH lookup, no shell). The GUI never opens the browser
        // itself here; this command decides below.
        const gui = nodeScriptCommand('gui/index.js');
        const child = spawn(gui.command, [...gui.args, '--port', String(port), '--no-open'], {
          detached: true,
          stdio: 'ignore',
        });
        let spawnError: Error | null = null;
        child.on('error', (err) => {
          spawnError = err;
          console.error(`  [pindex] Could not start GUI dashboard: ${err.message}`);
        });
        child.unref();

        // Hook mode must return quickly: do not wait for the server.
        if (noOpen) break;
        // 'error' for a missing executable fires on the next tick.
        await new Promise((r) => setImmediate(r));
        if (spawnError) { process.exitCode = 1; break; }

        // Wait for server to be ready (max 3s)
        for (let i = 0; i < 15; i++) {
          await new Promise((r) => setTimeout(r, 200));
          if (spawnError) break;
          const up = await new Promise<boolean>((resolve) => {
            const s = net.createConnection(port, 'localhost');
            s.on('connect', () => { s.destroy(); resolve(true); });
            s.on('error', () => resolve(false));
          });
          if (up) break;
        }
        if (spawnError) { process.exitCode = 1; break; }
        console.log(`  [pindex] Started GUI dashboard on port ${port}`);
      }

      if (!noOpen) {
        const { default: open } = await import('open');
        await open(`http://localhost:${port}`);
      }
      console.log(`  [pindex] Dashboard: http://localhost:${port}`);
      break;
    }

    case 'stats': {
      console.log('Run `pindex-gui` for full statistics. Or open http://localhost:7841');
      break;
    }

    case 'migrate': {
      const registry = new GlobalRegistry();
      const projects = registry.list();
      if (projects.length === 0) {
        console.log('No projects registered.');
        break;
      }
      console.log(`\n  Migrating ${projects.length} project(s) to local .pindex/ storage...\n`);
      for (const p of projects) {
        const oldDir = join(getProjectsDir(), p.hash);
        const oldDb  = join(oldDir, 'index.db');
        const newDir = join(p.path, '.pindex');
        const newDb  = join(newDir, 'index.db');

        process.stdout.write(`  ${p.name}\n  ${p.path}\n`);

        if (!existsSync(p.path)) {
          console.log(`    ⚠ project directory not found — skipped\n`);
          continue;
        }
        if (!existsSync(newDir)) mkdirSync(newDir, { recursive: true });

        if (existsSync(newDb)) {
          console.log(`    ✓ already at .pindex/index.db — skipped`);
        } else if (existsSync(oldDb)) {
          copyFileSync(oldDb, newDb);
          const oldMeta = join(oldDir, 'meta.json');
          if (existsSync(oldMeta)) copyFileSync(oldMeta, join(newDir, 'meta.json'));
          console.log(`    ✓ copied from ~/.pindex/projects/${p.hash}/`);
        } else {
          console.log(`    ⚠ no existing index found — will be built on next Claude Code start`);
        }
        writeMcpJson(p.path, p);
        injectGitignore(p.path);
        console.log(`    ✓ .mcp.json updated, .gitignore patched\n`);
      }
      console.log('  Done. Restart Claude Code in each project to activate.\n');
      break;
    }

    case 'uninstall': {
      console.log('Stopping any running daemons...');
      const registry = new GlobalRegistry();
      for (const p of registry.list()) {
        await stopDaemon(p.hash);
      }
      console.log(`Done. You can remove ~/.pindex (registry) and each project's .pindex/ folder manually to wipe all data.`);
      break;
    }

    case 'hook': {
      // Claude Code hook: must never fail or print errors. Lazy import keeps startup cheap.
      // Alias of the lean cli/hook-main.js entry that init installs.
      let out = '';
      try {
        if (args[0] === 'pre-tool-use') {
          const { runPreToolUseHook } = await import('./hook.js');
          const chunks: Buffer[] = [];
          for await (const c of process.stdin) chunks.push(c as Buffer);
          out = runPreToolUseHook({ stdin: Buffer.concat(chunks).toString('utf-8'), env: process.env });
        } else if (args[0] === 'session-start') {
          const { runSessionStartHook } = await import('./project-map.js');
          const chunks: Buffer[] = [];
          for await (const c of process.stdin) chunks.push(c as Buffer);
          out = runSessionStartHook({ stdin: Buffer.concat(chunks).toString('utf-8'), env: process.env });
        }
      } catch { out = ''; }
      process.stdout.write(out, () => process.exit(0));
      return;
    }

    case 'federate': {
      const sub = args[0];
      try {
        switch (sub) {
          case 'add': {
            const targetPath = args[1];
            if (!targetPath) {
              console.error('Usage: pindex federate add <path> [--name <name>]');
              process.exit(1);
            }
            const nameFlag = args.indexOf('--name');
            const name = nameFlag !== -1 ? args[nameFlag + 1] : undefined;
            await federateAdd(process.cwd(), targetPath, { name });
            break;
          }
          case 'remove': {
            const target = args[1];
            if (!target) {
              console.error('Usage: pindex federate remove <name|path>');
              process.exit(1);
            }
            await federateRemove(process.cwd(), target);
            break;
          }
          case 'list': {
            await federateList(process.cwd());
            break;
          }
          default:
            console.error(`Unknown federate subcommand: ${sub ?? '(none)'}. Use add | remove | list.`);
            process.exit(1);
        }
      } catch (err: unknown) {
        console.error('Error:', err instanceof Error ? err.message : err);
        process.exit(1);
      }
      break;
    }

    default:
      console.log(`
  pindex – MCP Codebase Indexer

  Usage: pindex [command] [options]

  Commands:
    (none)          Init this project: write .mcp.json, register globally
    init            Same as above

    add <path>      Link another repo for cross-repo search (auto-registers it; alias of federate add)
    remove          Unregister project, remove .mcp.json, CLAUDE.md section & hook
    remove <path>   Remove a federated repo link only (alias of federate remove)
    reinit          Re-inject PindeX section into CLAUDE.md
    reinit --force  Replace existing section with current template

    setup           One-time global setup (autostart config)
    status          Show all registered projects and their status
    list            List all registered projects

    index [path]    Manually index a directory (default: current directory)
    index --force   Force re-index all files

    gui             Open the monitoring dashboard in the browser
    gui --no-open   Start the dashboard in the background only (used by the SessionStart hook)
    stats           Show token stats overview

    migrate         Move all project indexes from ~/.pindex/projects/ to {project}/.pindex/
    hook pre-tool-use  Claude Code PreToolUse hook (reads hook JSON on stdin; installed by init)
    hook session-start Claude Code SessionStart hook: injects the project map (installed by init)

    uninstall       Stop all daemons (data kept in ~/.pindex)

  Examples:
    cd /my/project && pindex        # set up this project
    pindex add /other/project       # link another repo (auto-registers it; see also: pindex federate add|remove|list)
    pindex status                   # show all projects
    pindex-gui                      # open stats dashboard
`);
      break;
  }
}

main().catch((err: unknown) => {
  if (err instanceof RegistryLockError) {
    console.error(`Error: ${err.message}\nHint: remove ~/.pindex/registry.json.lock if no pindex process is running.`);
  } else if (err instanceof RegistryCorruptError) {
    console.error(`Error: ${err.message}\nHint: fix or delete ~/.pindex/registry.json.`);
  } else {
    console.error('Error:', err instanceof Error ? err.message : err);
  }
  process.exit(1);
});
