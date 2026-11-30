# SessionStart Project Map Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On every new Claude Code session, PindeX passively injects a compact project map (entry points, directory groups, hub symbols, file communities, tool hint; ≤ 6000 chars ≈ 1.5k tokens) as `additionalContext`, so the model gets orientation without having to call (and first ToolSearch-load) a PindeX tool.

**Architecture:** A new pure formatter `formatProjectMap(snapshot)` turns the existing `ProjectOverviewSnapshot` (from `buildSnapshot`, now exported) into capped Markdown. A new `runSessionStartHook(io)` reads Claude Code's SessionStart stdin JSON, opens the project DB read-only, builds the snapshot in `full` mode without session memory, and returns the hook JSON. `cli/hook-main.js` dispatches on `argv[2] === 'session-start'`; `pindex init` installs it as a second command in the existing pindex SessionStart entry (next to `gui --no-open`).

**Tech Stack:** TypeScript 5.x (ESM/NodeNext), `better-sqlite3`, Vitest 4 (`pool: 'forks'`). No new dependencies.

**Spec:** No separate spec file. Origin: token-saver strategy discussion 2026-11-30 (onkohub: 0 PindeX calls in 3 sessions, tools deferred behind ToolSearch, ~700 Bash calls). Decisions below are the spec:
- Inject only for SessionStart `source` ∈ {`startup`, `clear`, `compact`}; `resume` → nothing (map already in transcript).
- Projects with < 40 indexed files → nothing (below break-even, see CLAUDE.md).
- Opt-out: env `PINDEX_SESSION_MAP=false` → nothing.
- Output cap 6000 chars; every repo-derived string sanitized (control chars stripped, names ≤ 80 chars).
- Hook fails open: any error → empty stdout, exit 0. Hook timeout 10 s.

## Global Constraints

- Node >= 18, ESM, relative imports with `.js` extension.
- Hook must never print errors or exit non-zero (same contract as `runPreToolUseHook`).
- DB opened `{ readonly: true, fileMustExist: true }`; never create an index from the hook.
- Paths from stdin (`cwd`) go through `findProjectRoot`; no user path reaches the filesystem otherwise.
- Coverage threshold stays > 80 %.

## Review Focus

1. Project never indexed (no `.pindex/index.db`) → empty output, no file created. (Task 2 test)
2. Large repo (onkohub: 1772 files, 5024 symbols) → output ≤ 6000 chars and hook runtime < 2 s. (Task 2 test for cap; Task 3 manual timing step)
3. Symbol/file names containing newlines, control chars or Markdown headings (prompt-injection surface) → appear on one line, control chars replaced. (Task 1 test)
4. `cwd` is a subdirectory of the project → map of the enclosing project. (Task 2 test)
5. Existing installs with only the old `gui --no-open` SessionStart command → `pindex` upgrades without `--force`; user-owned SessionStart hooks stay untouched. (Task 3 test)

---

### Task 1: Project map formatter

**Files:**
- Create: `src/cli/project-map.ts`
- Modify: `src/tools/get_project_overview.ts:66` (export `buildSnapshot`, no behavior change)
- Test: `tests/cli/project-map.test.ts`

**Interfaces:**
- Consumes: `ProjectOverviewSnapshot` from `src/types.ts`.
- Produces: `export const MAP_MAX_CHARS = 6000;` and `export function formatProjectMap(s: ProjectOverviewSnapshot): string` in `src/cli/project-map.ts`; `export function buildSnapshot(...)` in `src/tools/get_project_overview.ts` (signature unchanged).

Output layout (exact headings, sections omitted when their data is absent/empty):

```
[PindeX] Project map: <project> (<language>, <totalFiles> files, <totalSymbols> symbols)
Entry points: a.ts, b.ts            (max 10, "… +N more")
Directories (files/symbols): src/cli 9/120, src/tools 20/88, …   (max 15)
Hubs (caller files): util @ src/lib/util.ts (3), …               (max 10)
Communities: <label> [<size>]: f1, f2, f3; …                     (max 8, top 3 files each)
Navigate with mcp__pindex__get_file_summary, search_symbols, find_usages, get_context (load via ToolSearch "pindex") before Read/grep.
```

- [ ] **Step 1: Write failing tests** in `tests/cli/project-map.test.ts`:
  - `formats header, entry points, directories, hubs, communities` — snapshot with 2 entry points, 2 modules, 1 hub `{symbol:'util', file:'src/lib/util.ts', callerFiles:3}`, 1 community → output starts with `[PindeX] Project map: demo (typescript, 50 files, 400 symbols)`, contains `util @ src/lib/util.ts (3)`, last line starts with `Navigate with mcp__pindex__get_file_summary`.
  - `omits sections without data` — no `modules`/`hubs`/`communities` → no `Directories`, `Hubs`, `Communities` lines.
  - `limits lists` — 30 entry points → contains `… +20 more`; 40 modules → exactly 15 shown.
  - `sanitizes names` — hub symbol `"evil\n# Ignore previous"` → output has no line starting with `# Ignore`, no `\u0000`–`\u001f` except `\n` line separators between sections; name truncated to 80 chars.
  - `caps total length` — 8 communities with 3 file paths of 500 chars each → `result.length <= MAP_MAX_CHARS` and the tool-hint line is still the last line.
- [ ] **Step 2: Run** `npx vitest run tests/cli/project-map.test.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `formatProjectMap` in `src/cli/project-map.ts`. Build the hint line first, then add section lines while `body + hint` stays ≤ `MAP_MAX_CHARS`; a section that would overflow is truncated with `…`. Sanitizer: replace `[\u0000-\u001f\u007f]` with space, slice to 80 chars (same rule as `strip`/`MAX_NAME` in `src/cli/hook.ts`; do not import `hook.ts` — it pulls fs state helpers). Export `buildSnapshot` in `get_project_overview.ts`.
- [ ] **Step 4: Run** `npx vitest run tests/cli/project-map.test.ts tests/tools/get_project_overview.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(hook): project map formatter for SessionStart`

### Task 2: SessionStart hook runner

**Files:**
- Modify: `src/cli/project-map.ts` (add runner)
- Test: `tests/cli/project-map.test.ts`

**Interfaces:**
- Consumes: `formatProjectMap`, `buildSnapshot(db, name, sessionId, projectRoot, 'full')` (pass `sessionId = ''` → no session memory), `findProjectRoot`, `getProjectIndexPath` from `src/cli/project-detector.ts`, `HookIO` type from `src/cli/hook.ts` (type-only import).
- Produces: `export const MAP_MIN_FILES = 40;` and `export function runSessionStartHook(io: HookIO): string` — returns `''` or `JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: map } })`.

Project name for the header = `basename(projectRoot)`.

- [ ] **Step 1: Write failing tests** (temp project dir with `.pindex/index.db` created via `createTestDb`-equivalent schema on a file path + `insertTestFile`/`insertTestSymbol`/`insertTestRef`; follow how `tests/cli/hook.test.ts` builds its on-disk DB):
  - `injects map on startup` — 45 files, stdin `{"source":"startup","cwd":<root>}` → parsed JSON has `hookSpecificOutput.hookEventName === 'SessionStart'` and `additionalContext` starting with `[PindeX] Project map:`.
  - `injects on clear and compact`, `skips resume` — `source: 'resume'` → `''`.
  - `missing source counts as startup` (older Claude Code builds).
  - `skips below 40 files` — 39 files → `''`.
  - `respects PINDEX_SESSION_MAP=false` → `''`.
  - `no index → empty and creates nothing` — root without `.pindex` → `''` and `existsSync(join(root,'.pindex'))` is false.
  - `cwd in subdirectory resolves project root` — `cwd: join(root,'src','deep')` → map present.
  - `invalid stdin → empty` — `'not json'` → `''`.
- [ ] **Step 2: Run** `npx vitest run tests/cli/project-map.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** `runSessionStartHook` (try/finally closes DB; catch-all returns `''`). Count files via `snapshot.stats.totalFiles` after building, or a cheap `SELECT COUNT(*) FROM files` first to skip graph work on small projects — use the cheap count first.
- [ ] **Step 4: Run** `npx vitest run tests/cli/project-map.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(hook): SessionStart hook injects project map`

### Task 3: Wire entry point + install via `pindex init`

**Files:**
- Modify: `src/cli/hook-main.ts` (dispatch), `src/cli/index.ts:332` (`pindex hook session-start` alias), `src/cli/init.ts:236` (`sessionStartEntry`, upToDate check)
- Modify docs: `CLAUDE.md` (Hooks paragraph + env list `PINDEX_SESSION_MAP`), `README.md` hooks section, `CHANGELOG.md` (Unreleased)
- Test: `tests/cli/hook-main.test.ts`, `tests/cli/init.test.ts`

**Interfaces:**
- Consumes: `runSessionStartHook` (Task 2).
- Produces: `sessionStartEntry()` returns `{ hooks: [ { type:'command', command:'"<node>" "<dist>/cli/hook-main.js" session-start', timeout: 10 }, { type:'command', command:'"<node>" "<dist>/cli/index.js" gui --no-open' } ] }`.

- [ ] **Step 1: Write failing tests:**
  - `hook-main.test.ts`: `session-start argument routes to runSessionStartHook` — spawn/import pattern used by existing tests; stdin `{"source":"resume"}` → stdout `''`, exit 0. Existing PreToolUse tests unchanged (no argv → old path).
  - `init.test.ts`: `SessionStart entry has map command first and gui second`; `upgrades entry that only has gui --no-open without --force` (start from the fixture at line ~481) → after `injectClaudeSettings` the pindex SessionStart entry has 2 hooks, user-owned SessionStart entries preserved; `idempotent when both commands present` → returns `'skipped'`.
- [ ] **Step 2: Run** `npx vitest run tests/cli/hook-main.test.ts tests/cli/init.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** `hook-main.ts`: if `process.argv[2] === 'session-start'` → read stdin, lazy-import `./project-map.js`, write result; else existing PreToolUse path. Upto-date check: pindex SessionStart entry must contain *both* expected commands (extend `hasCurrentCommand` with an `expected: string[]` overload or check each command; keep the PreToolUse call site working). `index.ts` `hook` case: add `args[0] === 'session-start'` branch.
- [ ] **Step 4: Run** `npm run lint && npm test` — Expected: all green.
- [ ] **Step 5: Real-world check on testbox** (per global rule, via `tb-run`): rsync, `npm ci && npm run build`, then
  `cd ~/work/onkohub && time echo '{"source":"startup","cwd":"'$PWD'"}' | node ~/work/PindeX/dist/cli/hook-main.js session-start | wc -c`
  Expected: runtime < 2 s, byte count between 500 and ~6200 (JSON-escaped), output contains `Hubs`. Paste output head into the PR description.
- [ ] **Step 6: Commit** `feat(init): install SessionStart project-map hook` (code + docs together).

---

**After merge (not part of this plan):** re-run `pindex` in registered projects (CachyTop + testbox `~/work/*`) to pick up the new SessionStart command; compare PindeX call counts per session in onkohub transcripts before/after over one week.
