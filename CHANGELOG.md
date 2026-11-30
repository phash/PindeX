# Changelog

## Unreleased

- `SessionStart` hook injects a compact project map (entry points, hubs, file communities; max 6000 characters) into the session context for indexed projects with at least 40 files. Installed by `pindex`/`pindex reinit` (upgrades existing entries without `--force`); `PINDEX_SESSION_MAP=false` disables it. Also available as `pindex hook session-start`.

## 1.9.1 — 2026-11-29

- Claude Code plugin: the MCP server is started with `npx -y --allow-scripts=better-sqlite3 -p pindex pindex-server`. npm 11.x and later block install scripts by default, so `better-sqlite3` had no native binary and the plugin's server crashed on start.
- README: install with `npm install -g pindex --allow-scripts=better-sqlite3` for the same reason.

## 1.9.0 — 2026-11-29

Four features taken over from a comparison with graphify.

### PreToolUse hook covers Bash and searches

- Matcher is now `Read|Bash|Grep`. A single Bash `cat`/`bat`/`less`/`more`/`nl` of one indexed, unchanged file is treated like a whole-file `Read`: the symbol outline is added as context, and with `PINDEX_HOOK_STRICT=1` the first full read per session and file is denied (state shared with `Read`). Commands with pipes, redirects, chains or substitutions, and ranged readers (`head`, `tail`, `sed`, `awk`) are ignored.
- A `Grep` tool call or Bash `grep`/`rg`/`git grep` whose pattern is a plain identifier (≥ 3 characters, `\b…\b` / `\<…\>` stripped) gets a hint with up to 10 indexed definitions of that name and a pointer to `find_usages`. Searches are never denied.
- Re-run `pindex` in each project: entries with the old `Read` matcher are upgraded automatically.

### New tool `get_affected` (17 tools now)

- Impact analysis of a change. Changed symbols come from `files` or from `git diff -U0 <base>` (default `HEAD`) plus untracked files; PindeX then walks the reverse call graph up to `max_depth` (default 3, max 8). Returns `{ changed, affected: [{ symbol, kind, file, line, depth, via, confidence }], affected_files, truncated }`. `affected_files` also lists files importing a changed file. Invalid refs return `{ error: "invalid_base" }`, git failures `{ error: "git_failed", message }`. Primary repo only; part of the core tool set.

### Call graph for Python, Go, Java, Rust, C#, Ruby and PHP

- New optional dependencies: tree-sitter grammars for these 7 languages (prebuilt binaries, compatible with tree-sitter 0.21). The regex extractors still produce symbols and imports; tree-sitter adds real symbol end lines, definitions the regex misses (e.g. Python methods in classes, Rust functions in `impl` blocks, as kind `method`) and call / `new` references. `find_usages`, `get_call_path`, `get_affected`, hubs and communities now work for these languages.
- `self` (Python, Ruby, Rust) and `$this` (PHP) count as the current object like `this`.
- Without the grammars (e.g. `--no-optional`) or on a parse error, files fall back to the plain regex result. Kotlin stays regex-only without call graph.
- The first re-index after upgrading records session observations for the newly found symbols once.

### Graph view in the dashboard

- `pindex-gui`: new **Graph** tab in the project detail with an interactive file graph (canvas force layout; drag, wheel zoom, pan, hover tooltip, click highlights neighbours, community legend). Nodes are the most connected files colored by community; links are weighted by calls and imports. Endpoint `GET /api/projects/:hash/graph?max=20..400` (default 150).

## 1.8.1 — 2026-10-24

- Security updates for production dependencies: `body-parser` 1.20.9 / 2.4.0 (GHSA-27r3-jxmh-p828, DoS via trailing bytes after a compressed body) and `zod` 4.6.7 (GHSA-mrhx-c7xc-m3w5, memory exhaustion on oversized constrained collections).
- Python LSP (`PINDEX_LSP=true`) now works on Windows: the bundled pyright is started as `node <pyright bin entry>` instead of through the `node_modules/.bin` shell shim (which is not spawnable without a shell, so the client silently fell back to regex parsing). The PATH fallback on Windows only accepts `pyright-langserver.exe`. An async spawn error no longer crashes the host process, and notifications to an already-exited server no longer raise unhandled EPIPE rejections.

## 1.8.0 — 2026-10-22

User-visible changes from the 2026-10-20 review-fix and call-graph branches.

### MCP tool output (smaller responses; tool names and required inputs unchanged)

- All tool results are compact JSON (no pretty-printing).
- `get_project_overview`: `mode: "brief"` returns counts only; `mode: "full"` (default) returns directory groups (top two path segments, max 50) with file/symbol counts instead of one entry per file.
- `search_symbols`: fields with default values are omitted (`summary` only when present, `isAsync`/`hasTryCatch` only when true, `project` only with more than one repository).
- `find_usages`: now backed by a resolved call graph. Entries are `{ file, line, caller, confidence }` (`project` only with more than one repository; the `context` field is gone). `confidence` is `EXTRACTED` (same file or via import) or `INFERRED` (unique name project-wide; member calls on another object only when the calling file is the target's file or imports from it). A name defined more than once without `file` returns `{ error: "ambiguous", candidates }`; an unknown name returns `{ error: "not_found" }`. Output is capped at 100 entries by default, `limit` (1–500) raises it. Only callable definitions (function, method, class, const) count.
- `get_api_endpoints`: the `handler` field is gone.
- New tool `get_call_path` (16 tools now): shortest call chain between two symbols (`from`/`to`, optional `from_file`/`to_file`, `max_depth` default 6, max 12). Returns `{ path, hops }` with edges tagged `EXTRACTED`/`INFERRED`, `{ path: null, hops: 0 }` when unreachable, `{ path: [], hops: 0 }` when `from` and `to` are the same symbol, or an `ambiguous` / `not_found` error per side. Primary repo only.
- `get_project_overview` `mode: "full"`: adds `hubs` (top 10 symbols by distinct calling files) and `communities` (top 8 file clusters from call and import edges, with label, size and top files) when the project has call edges. Member calls with common built-in method names (`arr.filter()`, `str.replace()`, …) on other objects are left out of both.
- Inputs are bounded (e.g. `limit` ≤ 100, `get_context` `range` ≤ 200, label ≤ 200 chars); out-of-range values return a validation error.
- Calls rejected in baseline mode now set `isError: true` (message unchanged). `get_token_stats` without `session_id` reports the current logging session; `start_comparison` switches logging (and baseline mode) to the new session, and the cumulative totals in live `token_event`s restart for it.

### Setup / CLI

- `.mcp.json` uses absolute paths (`command` = the `node` that ran `pindex`, `args` = absolute `dist/index.js`) and is merged instead of overwritten: other servers and keys are kept, invalid JSON is left untouched and reported.
- Re-running `pindex` rewrites `PROJECT_ROOT`, `INDEX_PATH`, `MONITORING_PORT` and `FEDERATION_REPOS` and keeps your settings for: `LANGUAGES`, `AUTO_REINDEX`, `GENERATE_SUMMARIES`, `SUMMARIZER_MODEL`, `MONITORING_AUTO_OPEN`, `EXPOSE_CORE_TOOLS_ONLY`, `OBSERVATION_RETENTION`, `PINDEX_PARSE_WORKERS`. Any other env key in the existing entry (e.g. `PINDEX_LSP`, `SUMMARIZER_API_KEY`, `SUMMARIZER_BASE_URL`, `PINDEX_BIND_HOST`, `NODE_OPTIONS`) is dropped and its name (never the value; names that are not plain `A-Z0-9_` identifiers are only counted) is printed, so a `.mcp.json` shipped with a repo cannot slip settings into your config; re-add trusted keys by hand.
- The PindeX repo's own `.mcp.json` is no longer tracked. Maintainers: run `pindex` in the repo once to regenerate it.
- The `SessionStart` hook (absolute node/script paths, `gui --no-open`) now lives in `.claude/settings.local.json`; a pindex entry in `.claude/settings.json` is moved there on the next `pindex` / `pindex reinit`. The `PreToolUse` hook lives there too (see below). `pindex remove` cleans both files. `pindex` adds `.claude/settings.local.json` to `.gitignore`.
- The GUI dashboard uses port 7841 by default (outside the per-project range 7842+); when busy it falls back to 7840…7836.
- `pindex add <path>` registers the target repo automatically if needed (alias of `pindex federate add`). `pindex add` / `pindex federate add|remove` rebuild the whole `pindex` entry in `.mcp.json` (absolute command, allowlisted env, `FEDERATION_REPOS` from the registry); hand-written `FEDERATION_REPOS` entries not in the registry are dropped.
- `FEDERATION_REPOS` is split on the OS path delimiter (`:` POSIX, `;` Windows) or may be a JSON array.
- A shutting-down server no longer deletes a PID file that a newer session has written.
- Working `PreToolUse` hook (`pindex hook`, replaces the previous no-op hook): when Claude Code reads a whole indexed, unchanged source file (no `offset`/`limit`), the hook adds a compact symbol outline (max 40 symbols) and points to `get_context`. With `PINDEX_HOOK_STRICT=1` the first such read per session and file is denied with the outline as reason. Files without symbols, documents and changed files are passed through silently. Re-run `pindex` in each project to replace an old hook entry.
- `pindex index` exits when indexing is done instead of staying alive.

### Indexing

- `PINDEX_LSP` is now **off by default**: only `PINDEX_LSP=true` enables Pyright for Python. Pyright reads the project's config and may run its configured interpreter, so enable it only for trusted repos.
- Arrow-function constants (`export const f = () => …`) are indexed with kind `function`. The first re-index after upgrading records `sig_changed` session observations for these symbols once.
- A newly added file now resolves imports of already indexed files that previously pointed at the missing file.
- Call references (calls and `new`, with the enclosing symbol) are extracted for TypeScript/JavaScript/Vue/Svelte and stored in the new `symbol_refs` table (schema v6, replaces the never-filled `usages` table). The upgrade resets the hash of TS/JS/Vue/Svelte files once so the next index run re-parses them; existing LLM summaries are reused for that run.
- On Windows, indexed paths are stored with forward slashes (`glob` now runs with `posix: true`); before, watcher-added files were not linked to their importers there.
- File watcher moved to chokidar 4 (removes the vulnerable `braces` dependency, GHSA-vfj7-8cjw-p6xm). chokidar 4 has no glob support, so the watcher now watches the project root and filters with the same globs as the initial index (`minimatch`, dot files and dot directories excluded, ignored directories such as `node_modules` are not descended).

### Dependencies

- Security updates via the lockfile: `@modelcontextprotocol/sdk` 1.32.1 (minimum raised to ^1.32.1), `express` transitive deps (`proxy-addr`, `qs`, `body-parser`, `ip-address`, `fast-uri`, `hono`, `brace-expansion`), `vitest` 4.1.12 (dev). `npm audit` reports 0 vulnerabilities.
