# PindeX – MCP Codebase Indexer

**Structural codebase indexing for AI coding assistants — significantly fewer tokens for code exploration in medium-to-large projects.**

PindeX is an [MCP (Model Context Protocol)](https://modelcontextprotocol.io) server that parses your project with `tree-sitter` and regex-based extractors, stores symbols, imports, and dependency graphs in a local SQLite database, and exposes 17 targeted tools so AI assistants can answer questions about your code — and your documentation — without reading entire files.

**Supported languages:** TypeScript, JavaScript, Java, Kotlin, Python, PHP, Vue, Svelte, Ruby, C#, Go, Rust

---

## Contents

- [How It Works](#how-it-works)
- [When Is PindeX Worth Using?](#when-is-pindex-worth-using)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Multi-Project & Federation](#multi-project--federation)
- [MCP Tools](#mcp-tools)
  - [Code tools](#code-tools)
  - [Document & context tools](#document--context-tools)
- [Environment Variables](#environment-variables)
- [Integrations](#integrations)
  - [Claude Code](#claude-code)
  - [Goose](#goose)
- [CLI Reference](#cli-reference)
- [Monitoring Dashboard](#monitoring-dashboard)
- [Development](#development)
- [Project Structure](#project-structure)

---

## How It Works

```
Your project files
       │
       ├── .ts/.js  ──►  tree-sitter AST  ──►  symbols, imports, dependencies
       │                                              │
       └── .md/.yaml/.txt  ──►  chunker  ──────────► documents (heading/line chunks)
                                                      │
  Claude calls save_context(…)  ──────────────────► context_entries
                                                      │
                                                      ▼
  SQLite (FTS5)  ← stored in {project}/.pindex/index.db
  ├── files            (path, hash, language, token estimate)
  ├── symbols          (name, kind, signature, lines)       ─► search_symbols
  ├── dependencies     (import graph)                       ─► get_dependencies
  ├── symbol_refs      (call sites, resolved at query time) ─► find_usages
  ├── documents        (text chunks from .md/.yaml/.txt)    ─► search_docs
  ├── context_entries  (notes saved by Claude mid-session)  ─► search_docs
  └── token_log        (per-session metrics)
       │
       ▼
  14 MCP tools  ──── stdio ────► Claude Code / Goose / any MCP client
```

Instead of sending full file contents to the AI, PindeX lets it call `search_symbols`, `search_docs`, `get_context`, or `get_file_summary` — returning only what it actually needs.
Claude can also persist important facts across sessions with `save_context`, then retrieve them later with `search_docs` instead of re-reading large files.
Token savings are tracked per session and visible in a live web dashboard.

---

## When Is PindeX Worth Using?

PindeX adds a fixed overhead per API turn (its 14 tool definitions are sent with every request). The overhead pays off when the project is large enough — and the questions complex enough — that the savings from targeted symbol lookups exceed that cost.

### Realism benchmark (Sonnet 4.6, N=1, 6 Q&A tasks per codebase)

A/B comparison: vanilla Claude Code (no PindeX MCP server, only native `Read`/`Grep`/`Glob`) vs. Claude Code with PindeX registered, on identical prompts.

| Codebase | Baseline tokens | PindeX tokens | Ratio | Reduction |
|---|---:|---:|---:|---|
| PindeX itself (~50 files) | 742 607 | 603 160 | 0.812 | **−19 %** |
| `microsoft/typescript-eslint` (~600 files) | 948 848 | 779 469 | 0.821 | **−18 %** |

**Where the savings come from**: multi-hop / dependency-graph queries (e.g. "which modules does `src/indexer/index.ts` import?", "explain how `processParsedFile` interacts with the AST diff engine") deliver per-task ratios of 0.55 / 0.65 — PindeX wins clearly. Single-symbol lookups (e.g. "where is class X defined?") wash to ratio ~1.0; Claude can read the project's `CLAUDE.md` from the prompt cache and answer directly without any file reads in either condition.

100 % cache-read share in both conditions means the 14-tool overhead is fully amortised by Anthropic's prompt cache after the first turn. There is no latency penalty.

Full report: [`benchmarks/results/2026-04-25-realism-3.md`](benchmarks/results/2026-04-25-realism-3.md). Re-run yourself with `npm run bench:realism`.

### Caveats

- **N=1 across 12 tasks total.** Stochastic variance means the headline number is in the 15–25 % range, not a precise 18.5 %. For marketing-grade numbers, repeat at N=3.
- **Q&A workload only.** Coding tasks ("implement feature X") are not measured; the cost profile is likely different and possibly less favourable.
- **TypeScript-heavy codebases.** Both targets are pure TS / TS-monorepo. Python, Java, Go, Rust, C#, Ruby and PHP get symbols from regex extractors plus tree-sitter for symbol ranges, nested methods and the call graph (since 1.9.0); Kotlin is regex-only without call graph. The benefit on those stacks was not benchmarked.
- **Older marketing copy claimed "80–90 % token reduction".** That number was aspirational and is not what the realism benchmark produces. The honest figure is ~18–19 %.

### Rule of thumb

PindeX is beneficial when:

| Condition | Threshold |
|---|---|
| Number of files | ≥ 40 |
| Average file length | ≥ 150 lines/file |
| Question type | Multi-hop / dependency / impact analysis (single-symbol lookups break even) |

**Built-in recommendation:** `get_project_overview` always returns an `index_recommendation` field:

```json
{
  "index_recommendation": {
    "worthwhile": false,
    "reason": "Small project (25 files, avg ~76 lines/file) — direct reads may be more efficient than index overhead",
    "avgFileLinesEstimate": 76,
    "breakEvenFiles": 40
  }
}
```

> **Where PindeX's value is largest:** sessions that bounce across many files (impact analysis, refactoring research, onboarding to an unfamiliar codebase). Sessions that are mostly editing one file get little benefit and may pay net overhead.

---

## Requirements

| Dependency | Version |
|---|---|
| Node.js | ≥ 18.0.0 |
| npm | ≥ 8 |
| Operating System | macOS, Linux, Windows (WSL recommended) |

> **Note:** `better-sqlite3` ships prebuilt binaries for most platforms. If your environment is unusual, `npm install` will compile from source — you'll need `python3` and a C++ compiler (`build-essential` / Xcode CLT).

---

## Installation

### Install from npm (recommended)

```bash
npm install -g pindex --allow-scripts=better-sqlite3
```

npm 11.x and later block dependency install scripts by default, so `better-sqlite3` ends up without its native binary (`Could not locate the bindings file`). `--allow-scripts=better-sqlite3` lets only that package fetch its prebuilt binary; the tree-sitter grammars load their bundled prebuilds without install scripts. On older npm the flag is ignored with a warning.

### Install as a Claude Code plugin

Zero-config — no `pindex init` needed. Add the marketplace and install; the MCP
server self-configures per project (detects the project root and languages, and
self-registers so the dashboard sees it):

```text
/plugin marketplace add phash/PindeX
/plugin install pindex@phash
```

Then run `/reload-plugins` (or restart Claude Code). PindeX now activates
automatically in every project you open.

### Install from source

```bash
git clone https://github.com/phash/PindeX.git
cd PindeX
npm install
npm run build
npm install -g .
```

This makes three commands available globally:

| Command | Purpose |
|---|---|
| `pindex` | CLI — init, federation, status |
| `pindex-server` | MCP stdio server (Claude Code spawns this automatically) |
| `pindex-gui` | Aggregated dashboard for all projects |

---

## Quick Start

### 1. Set up a project

Run `pindex` (with no arguments) in any project directory:

```bash
cd /my/project
pindex
```

PindeX will:
1. Walk upward from your current directory to find the project root (`package.json`, `.git`, etc.)
2. Assign a dedicated monitoring port for this project
3. Merge a `pindex` server entry into `.mcp.json` in the project root (other servers and keys in an existing file are preserved; an invalid-JSON file is left untouched and reported). Re-running keeps your settings for: `LANGUAGES`, `AUTO_REINDEX`, `GENERATE_SUMMARIES`, `SUMMARIZER_MODEL`, `MONITORING_AUTO_OPEN`, `EXPOSE_CORE_TOOLS_ONLY`, `OBSERVATION_RETENTION`, `PINDEX_PARSE_WORKERS`. Any other env key in the existing entry (e.g. `PINDEX_LSP`, `SUMMARIZER_API_KEY`, `SUMMARIZER_BASE_URL`, `PINDEX_BIND_HOST`, `NODE_OPTIONS`) is dropped and its name (never the value) is printed, so a `.mcp.json` shipped with a repo cannot slip settings into your config; re-add trusted keys by hand. `command` is the absolute path of the `node` that ran `pindex`, `args` the absolute path of `dist/index.js` — no PATH lookup needed
4. Register the project in `~/.pindex/registry.json`
5. Inject a PindeX workflow section into `CLAUDE.md` (created if missing)
6. Install two Claude Code hooks, both in `.claude/settings.local.json` (both marked with `"_pindex": "pindex-hook"`; your own hooks are kept). They contain machine-specific absolute paths, so `pindex` adds that file to `.gitignore` (together with `.pindex/`):
   - `PreToolUse` (matcher `Read|Bash|Grep`, 5 s timeout) — when the agent reads a whole source file (`Read` without `offset`/`limit`, or a single Bash `cat`/`bat`/`less`/`more`/`nl` of one file) that is indexed and unchanged since indexing, the hook injects a compact symbol outline (`name(kind)@start-end`, max 40 symbols) as context. Targeted reads (`offset`/`limit`), unindexed or modified files and documents are left alone; it fails open on any error. Set `PINDEX_HOOK_STRICT=1` to deny the first whole-file read per session and file instead (the outline is the reason shown to the model). When the agent searches for a plain identifier (`Grep` tool, Bash `grep`/`rg`/`git grep`), the hook lists up to 10 indexed definitions of that name and points to `find_usages` (searches are never denied). Bash commands with pipes, redirects or chains are ignored. The old no-op `PreToolUse` entry in `.claude/settings.json` is removed automatically on re-run (no `--force` needed); an entry with the old `Read` matcher is upgraded
   - `SessionStart` — (1) injects a compact project map (entry points, hub symbols, file communities; max 6000 characters) as context on `startup`/`clear`/`compact` for indexed projects with at least 40 files; set `PINDEX_SESSION_MAP=false` (or `0`/`off`/`no`) to disable; (2) starts the dashboard in the background (`gui --no-open`); both commands run in parallel. `PINDEX_SESSION_MAP` and `PINDEX_HOOK_STRICT` are read from Claude Code's own environment: set them in your shell or under `env` in `.claude/settings(.local).json`, not in `.mcp.json`. Existing installs pick this up by re-running `pindex`. A pindex `SessionStart` entry left in `settings.json` by older versions is moved there automatically

Output:
```
  ╔══════════════════════════════════════════╗
  ║           PindeX – Ready                 ║
  ╚══════════════════════════════════════════╝

  Project   : /my/project
  Index     : /path/to/project/.pindex/index.db
  Port      : 7856
  Config    : .mcp.json (written)
  CLAUDE.md : section added
  Hooks     : created

  ── Next steps ─────────────────────────────
  1. Restart Claude Code in this directory
  2. Open the dashboard:  pindex-gui
```

### 2. Restart Claude Code

Claude Code auto-discovers `.mcp.json`. On the next startup it will spawn the server (absolute `node` + `dist/index.js`) with the correct `PROJECT_ROOT` — the index is built automatically in the background.

### 3. Use the tools

Once connected, your AI assistant can call tools like:

```
search_symbols("AuthService")
get_file_summary("src/auth/service.ts")
get_context("src/auth/service.ts", 42, 20)
find_usages("validateToken")
get_dependencies("src/api/routes.ts", "both")

# Documentation and context memory:
search_docs("authentication JWT")          # search CLAUDE.md, README.md, …
get_doc_chunk("CLAUDE.md", 2)             # read one section only
save_context("Decision: use JWT …", "auth")  # store for future sessions
```

### 4. Open the dashboard

```bash
pindex-gui
```

Opens `http://localhost:7841` — an aggregated dashboard showing token savings, symbol counts, and session stats for **all** registered projects. The savings figures reflect tokens saved on PindeX tool calls; see the note in [How It Works](#how-it-works) for context.

---

## Multi-Project & Federation

### Multiple independent projects

Each project gets its own `.mcp.json` (pointing to its own `PROJECT_ROOT`) and its own SQLite database at `{project}/.pindex/index.db`. When Claude Code opens Project A, it spawns `pindex-server` with `PROJECT_ROOT=/path/to/project-a` — it never touches Project B's index.

```bash
cd /project-a && pindex   # registers project-a
cd /project-b && pindex   # registers project-b, different port + different DB
```

### Linking repos (federation)

Federate other indexed PindeX projects into the current project so all read-only tools can search across them in one query.

**CLI commands:**

```bash
cd /my/main-project
pindex federate add /path/to/other-repo
pindex federate list
pindex federate remove other-repo
```

Federated repos appear under stable names (the directory basename, with a hash suffix on collision). Every search/lookup tool returns results tagged with `project: <name>`.

**Scoping queries to federated repos:**

To scope a query to a subset of federated repos, use the optional `repos` parameter in any read-only tool:

```jsonc
// MCP tool call (example)
search_symbols({ "query": "AuthService", "repos": ["main", "auth-service"] })
```

The `repos` parameter accepts a list of project names and restricts results to only those repos. Omit the parameter to search all federated repos + the main project.

**Which tools support federation:**

The 9 read-only tools (`search_symbols`, `find_usages`, `get_symbol`, `get_file_summary`, `get_context`, `get_dependencies`, `get_project_overview`, `search_docs`, `get_doc_chunk`) accept an optional `repos: string[]` param to scope to specific federated repos.

The 5 write/session tools (`reindex`, `save_context`, `get_session_memory`, `start_comparison`, `get_token_stats`) stay strictly local and do not accept the `repos` param.

**Legacy env var:**

The `FEDERATION_REPOS` env var (paths separated by the OS path delimiter — `:` on macOS/Linux, `;` on Windows — or a JSON array) is still supported for backward compatibility and is what the CLI writes to `.mcp.json`:

```bash
FEDERATION_REPOS=/path/to/repo-a:/path/to/repo-b pindex-server
```

For new setups, prefer the CLI commands (`pindex federate add/remove/list`) over manually editing the env var.

**View all projects:**

```bash
pindex status
```

```
  2 registered project(s):

  [idle]  project-a  + 1 federated repo(s)
           /home/user/project-a
           port: 9304  index: /home/user/project-a/.pindex/

  [running (PID 48213)]  project-b
           /home/user/project-b
           port: 8219  index: /home/user/project-b/.pindex/
```

---

## MCP Tools

All 14 tools are available over stdio transport.

### Code tools

### `search_symbols`

Full-text search across all indexed symbols (names, signatures, summaries) using SQLite FTS5.
When federation is active, results from linked repos include a `project` field.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `query` | string | ✓ | Search term (supports FTS5 syntax) |
| `limit` | number | | Max results per project (default: 20) |

**Returns:** List of matching symbols with name, kind, signature, file path, and line number.

---

### `get_symbol`

Detailed information about a specific symbol including its signature, location, and the files it depends on.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `name` | string | ✓ | Symbol name |
| `file` | string | | Narrow results to a specific file path |

**Returns:** Symbol record + file-level dependency list.

---

### `get_context`

Read a slice of a source file centred around a given line. Files are read from disk at call time — only metadata lives in the DB.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `file` | string | ✓ | File path (relative to `PROJECT_ROOT`) |
| `line` | number | ✓ | Centre line |
| `range` | number | | Lines above and below (default: 30) |

**Returns:** Code snippet with detected language and line numbers.

---

### `get_file_summary`

High-level overview of a file without loading its full content.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `file` | string | ✓ | File path |

**Returns:** Language, summary text, all symbols (with kind + signature), imports, and exports.

---

### `find_usages`

Call sites of a symbol, resolved through the call graph.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `symbol` | string | ✓ | Symbol name to look up |
| `file` | string | | File defining the symbol, to disambiguate same-named definitions |
| `limit` | number | | Max results (default 100, max 500) |

**Returns:** List of `{ file, line, caller, confidence }` entries (`project` added when federated; default 100 results, `limit` up to 500, extra ones are cut without a marker). `confidence` is `EXTRACTED` (same file or via import) or `INFERRED` (unique name project-wide). Member calls on a receiver other than `this` (`date.format()`) are never `EXTRACTED`, and only `INFERRED` when the calling file is the target's file or imports anything from it (so `arr.filter()` does not land on an unrelated `RepoSet.filter`). Only callable definitions (function, method, class, const) are considered. `file` may be relative or absolute inside the repo root. A name defined more than once without `file` returns `{ error: "ambiguous", candidates: [{ file, line, kind }] }`; an unknown name returns `{ error: "not_found" }`.

---

### `get_call_path`

Shortest call chain from symbol A to symbol B, resolved through the call graph.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `from` | string | ✓ | Caller symbol name |
| `to` | string | ✓ | Callee symbol name |
| `from_file` | string | | File defining `from`, to disambiguate |
| `to_file` | string | | File defining `to`, to disambiguate |
| `max_depth` | number | | Max call hops (default 6, max 12) |

**Returns:** `{ path: [{ from, to, file, line, confidence }], hops }`, `{ path: null, hops: 0 }` when no chain exists within `max_depth`, or `{ path: [], hops: 0 }` when `from` and `to` are the same symbol. Module-level calls are not traversed. An ambiguous or unknown endpoint returns `{ error: "ambiguous", side, candidates }` / `{ error: "not_found", side }`. Primary repo only (no `repos` param).

---

### `get_affected`

Impact analysis: which symbols and files are affected by a change, through the reverse call graph.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `files` | string[] | | Changed files (project-relative). Every symbol in them counts as changed. Without `files`, PindeX reads `git diff -U0 <base>` plus untracked files |
| `base` | string | | Git ref to diff against (default `HEAD`, i.e. uncommitted changes) |
| `max_depth` | number | | Caller levels to follow (default 3, max 8) |
| `limit` | number | | Max affected callers (default 100, max 500) |

**Returns:** `{ changed: [{ symbol, kind, file, line }], affected: [{ symbol, kind, file, line, depth, via, confidence }], affected_files, truncated }`. Changed symbols are those whose indexed line range overlaps a changed hunk. `affected` lists callers of callers up to `max_depth` (`via` = the callee it reaches, `confidence` = `INFERRED` if any edge on the path is inferred). `affected_files` adds files that import a changed file. Errors as data: `{ error: "invalid_base" }`, `{ error: "git_failed", message }`. Primary repo only.

---

### `get_dependencies`

Import graph for a file — what it imports, what imports it, or both.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `target` | string | ✓ | File path |
| `direction` | `"imports"` \| `"imported_by"` \| `"both"` | | Default: `"both"` |

**Returns:** Dependency list with resolved file paths and imported symbol names.

---

### `get_project_overview`

Project-wide statistics. Optional `mode`: `brief` (counts only) or `full` (default, adds directory groups, hub symbols and file communities).
When federation is active, also includes stats for each linked repository.

**Returns:** Total file count, dominant language, entry points (`index`, `main`, `app` files), in full mode directory groups (top two path segments, max 50) with file and symbol counts, `hubs` (top 10 symbols by distinct caller files) and `communities` (up to 8 file clusters from imports + call edges, labelled by their common directory when it has at least two segments, otherwise by the top non-test file; omitted when no call edges exist; member calls with built-in method names such as `arr.filter()` on other objects are ignored for both), an `index_recommendation` field (see [When Is PindeX Worth Using?](#when-is-pindex-worth-using)), and (if federated) per-repo breakdowns.

---

### `reindex`

Rebuild the index for a single file or the entire project.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `target` | string | | File path or omit for full project reindex |

**Returns:** Count of indexed / updated / error files.

---

### `get_token_stats`

Token usage and savings statistics for a session.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `session_id` | string | | Defaults to the session currently being logged (the server's session, or the one opened by the last `start_comparison`) |

**Returns:** Total tokens used, estimated tokens without the index, net savings, and savings percentage.

---

### `start_comparison`

Create a labelled A/B testing session to compare indexed vs. baseline token usage.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `label` | string | ✓ | Human-readable session name |
| `mode` | `"indexed"` \| `"baseline"` | ✓ | Tracking mode |

**Returns:** `session_id` and the monitoring dashboard URL.

Side effects: all following tool calls are logged to the new session (so `get_token_stats` without `session_id` reports it). With `mode: "baseline"` every query tool returns the error `Index disabled for baseline measurement` (with `isError: true`) until the next `start_comparison` with `mode: "indexed"`; `get_token_stats` and `start_comparison` keep working.

---

### `get_session_memory`

Query passive session observations — facts and patterns the system recorded automatically by observing tool calls and file changes. No `save_context` calls required.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `session_id` | string | | Filter by session ID |
| `file` | string | | Filter by file path |
| `symbol` | string | | Filter by symbol name |

**Returns:** List of observations with type, content, linked symbol/file, and a `stale` flag (set when the linked symbol changed since the observation was recorded).

Observations are also surfaced automatically inside `get_project_overview`, `get_symbol`, and `get_file_summary` — you rarely need to call this tool directly.

---

### Document & context tools

These three tools extend PindeX beyond code: documentation files are indexed automatically alongside source files, and Claude can persist notes to a persistent knowledge store.

**What gets indexed as documents:**

| File type | Chunking strategy |
|---|---|
| `.md` / `.markdown` | Split at `#` / `##` / `###` heading boundaries — each section is one chunk |
| `.yaml` / `.yml` | Fixed 50-line chunks |
| `.txt` | Fixed 50-line chunks |

Documents are discovered by `indexAll()` and kept in sync by the same MD5-hash incremental indexer used for code files.

---

### `search_docs`

Full-text search (FTS5) across indexed document chunks **and** saved context entries.
Use this instead of loading entire documentation files.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `query` | string | ✓ | Search term |
| `limit` | number | | Max results (default: 20) |
| `type` | `"docs"` \| `"context"` \| `"all"` | | Filter by source (default: `"all"`) |

**Returns:** List of matches, each with:
- `type` — `"doc"` (from a file) or `"context"` (saved by Claude)
- `content_preview` — first 200 characters of the chunk
- `file`, `heading`, `start_line` — for `"doc"` results, enables precise navigation
- `tags`, `session_id`, `created_at` — for `"context"` results

---

### `get_doc_chunk`

Retrieve the full content of one or all chunks of an indexed document.
More token-efficient than `get_context` for large documentation files because it returns pre-segmented sections.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `file` | string | ✓ | File path (project-relative) |
| `chunk_index` | number | | Specific chunk to retrieve — omit for all chunks |

**Returns:** `{ file, total_chunks, chunks: [{ index, heading, start_line, end_line, content }] }`

**Typical workflow:**

```
search_docs("authentication JWT")
→ { file: "CLAUDE.md", heading: "Authentication", start_line: 12, chunk_index: 2 }

get_doc_chunk("CLAUDE.md", 2)
→ full text of the Authentication section only
```

---

### `save_context`

Persist an important fact, decision, or snippet to the context store.
Entries are searchable across all future sessions via `search_docs`.

Use this to offload information from the context window — instead of keeping a long summary in the prompt, write it once and retrieve it on demand.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `content` | string | ✓ | The text to store |
| `tags` | string | | Comma-separated keywords for better retrieval (e.g. `"auth,jwt,security"`) |

**Returns:** `{ id, session_id, created_at }`

**Example — saving a decision:**

```
save_context(
  "JWT expiry: access=1h, refresh=7d. Refresh stored in Redis. See src/auth/tokens.ts.",
  "auth,jwt,redis"
)
```

**Example — retrieving it in a later session:**

```
search_docs("JWT expiry", type: "context")
→ { content_preview: "JWT expiry: access=1h, refresh=7d …", tags: "auth,jwt,redis" }
```

---

## Environment Variables

These are set automatically in the generated `.mcp.json` — you rarely need to change them by hand.

| Variable | Default | Description |
|---|---|---|
| `PROJECT_ROOT` | `.` | Root directory of the project to index |
| `INDEX_PATH` | `{project}/.pindex/index.db` | Path to the SQLite database |
| `LANGUAGES` | `typescript,javascript` | Comma-separated list of languages to index. Supported values: `typescript`, `javascript`, `java`, `kotlin`, `python`, `php`, `vue`, `svelte`, `ruby`, `csharp`, `go`, `rust` |
| `AUTO_REINDEX` | `true` | Watch for file changes and reindex automatically |
| `MONITORING_PORT` | assigned per-project | Port for the live dashboard + WebSocket |
| `MONITORING_AUTO_OPEN` | `false` | Open the dashboard in the browser on startup |
| `BASELINE_MODE` | `false` | Disable the index entirely (for A/B baseline sessions) |
| `GENERATE_SUMMARIES` | `false` | Generate LLM summaries per file and symbol (requires `SUMMARIZER_API_KEY`) |
| `SUMMARIZER_API_KEY` | _(empty)_ | API key for the LLM summarization provider |
| `SUMMARIZER_BASE_URL` | `https://api.openai.com/v1` | Base URL for the OpenAI-compatible chat completions API. Works with OpenAI, Ollama, LiteLLM, Anthropic proxy, etc. |
| `SUMMARIZER_MODEL` | `gpt-4o-mini` | Model name for summarization requests |
| `PINDEX_PARSE_WORKERS` | _(empty)_ | Parse workers (0=sync, empty=auto) |
| `PINDEX_BIND_HOST` | `127.0.0.1` | Bind host for monitoring/GUI (default loopback) |
| `PINDEX_LSP` | _(off)_ | Opt-in LSP parsing for Python: only `true` enables Pyright, anything else uses the regex parser. See [Python (LSP)](#python-lsp) for the trust note |
| `FEDERATION_REPOS` | _(empty)_ | Absolute paths separated by the OS path delimiter (`:` posix, `;` Windows) or a JSON array to linked repositories |
| `DOCUMENT_PATTERNS` | `**/*.md,**/*.markdown,**/*.yaml,**/*.yml,**/*.txt` | Glob patterns for document files to index alongside code |
| `OBSERVATION_RETENTION` | `permanent` | How long passive session observations are kept: `permanent`, `session`, or `Nd` (e.g. `30d`) |

---

## Integrations

### Claude Code

Run `pindex` in each project you want to index. The command writes `.mcp.json` automatically:

```bash
cd /my/project
pindex
# → .mcp.json written
# restart Claude Code → pindex-server starts automatically
```

The `pindex` entry in `.mcp.json` (auto-generated; other servers in the file are left alone). `command`/`args` are absolute paths to the Node binary and the installed `dist/index.js`; `pindex remove` deletes only the `pindex` entry. `.mcp.json` contains machine-specific paths, so keep it out of version control (`.gitignore`):

```json
{
  "mcpServers": {
    "pindex": {
      "command": "/usr/bin/node",
      "args": ["/usr/lib/node_modules/pindex/dist/index.js"],
      "env": {
        "PROJECT_ROOT": "/absolute/path/to/project",
        "INDEX_PATH": "/path/to/project/.pindex/index.db",
        "MONITORING_PORT": "7856",
        "AUTO_REINDEX": "true",
        "GENERATE_SUMMARIES": "false",
        "MONITORING_AUTO_OPEN": "false",
        "BASELINE_MODE": "false"
      }
    }
  }
}
```

With federation (`pindex add /other/project`):

```json
{
  "mcpServers": {
    "pindex": {
      "command": "/usr/bin/node",
      "args": ["/usr/lib/node_modules/pindex/dist/index.js"],
      "env": {
        "PROJECT_ROOT": "/absolute/path/to/project",
        "FEDERATION_REPOS": "/absolute/path/to/other/project",
        "..."
      }
    }
  }
}
```

---

### Goose

[Goose](https://block.github.io/goose/) reads extensions from `~/.config/goose/config.yaml`.

**Step 1 — Install PindeX:**

```bash
git clone https://github.com/phash/PindeX.git
cd PindeX && npm install && npm run build && npm install -g .
```

**Step 2 — Run `pindex` in your project** to get the assigned hash and port:

```bash
cd /my/project && pindex
```

**Step 3 — Edit `~/.config/goose/config.yaml`:**

```yaml
extensions:
  pindex:
    name: PindeX
    type: stdio
    cmd: pindex-server
    args: []
    envs:
      PROJECT_ROOT: /absolute/path/to/project
      INDEX_PATH: /absolute/path/to/project/.pindex/index.db
      LANGUAGES: typescript,javascript
      AUTO_REINDEX: "true"
      GENERATE_SUMMARIES: "false"
      MONITORING_PORT: "{port}"
      MONITORING_AUTO_OPEN: "false"
      BASELINE_MODE: "false"
    enabled: true
    timeout: 300
```

Replace the paths and `{port}` with the values shown by `pindex`. A ready-to-copy template is available in [`goose-extension.yaml`](./goose-extension.yaml).

**Step 4 — Restart Goose:**

```bash
goose session start
```

---

### Python (LSP)

PindeX ships with Pyright as an optional dependency. LSP parsing is **opt-in**: set `PINDEX_LSP=true` (e.g. in the `env` of the `pindex` entry in `.mcp.json`; for safety re-running `pindex` drops it and prints its name, so re-add it afterwards) and Pyright's LSP server produces the precise symbol tree instead of the default regex extractor. If Pyright is missing (for example when installed with `--no-optional`), PindeX logs a one-time warning and falls back to the regex path.

**Trust note:** with `PINDEX_LSP=true`, Pyright reads the indexed project's `pyrightconfig.json` (and `pyproject.toml` settings) and may run the Python interpreter configured there. Enable it only for repositories you trust. PindeX resolves Pyright from its own installation or `PATH` (never from inside the project) and starts it with a working directory outside the project.

---

## CLI Reference

```
pindex [command] [options]
```

| Command | Description |
|---|---|
| _(no args)_ / `init` | Set up this project: write `.mcp.json`, inject `CLAUDE.md` section + hooks, register globally |
| `reinit` | Re-inject PindeX section into `CLAUDE.md` and the hooks into `.claude/settings.json` / `.claude/settings.local.json` (e.g. after an update) |
| `reinit --force` | Replace the existing section with the current template |
| `add <path>` | Link another repo for cross-repo search (federation) |
| `remove` | Fully unregister project: remove `.mcp.json`, `CLAUDE.md` section, hooks, stop daemon |
| `remove <path>` | Remove a federated repo link only |
| `setup` | One-time global setup (autostart config) |
| `status` | Show all registered projects and their status |
| `list` | List all registered projects (compact) |
| `index [path]` | Manually index a directory (default: current directory) |
| `index --force` | Force full reindex, bypassing MD5 hash checks |
| `gui` | Open the aggregated monitoring dashboard in the browser |
| `stats` | Print a short stats summary |
| `uninstall` | Stop all daemons (data stays in `~/.pindex`) |

**Examples:**

```bash
# Set up a new project
cd /my/project && pindex

# Link project-b for cross-repo search (registers it automatically; alias of `pindex federate add`)
pindex add /my/project-b

# Check all registered projects
pindex status

# Manually force a full reindex
pindex index --force

# Index a Java + Vue project
LANGUAGES=typescript,javascript,java,vue pindex index --force

# Re-inject CLAUDE.md section (e.g. after updating pindex)
pindex reinit --force

# Fully remove pindex from a project
pindex remove

# Open the dashboard
pindex-gui
```

---

## Monitoring Dashboard

### Per-project dashboard

Each `pindex-server` instance starts a monitoring server on its assigned port. Open it at:

```
http://localhost:{MONITORING_PORT}
```

Or let it open automatically on startup:

```bash
MONITORING_AUTO_OPEN=true node dist/index.js
```

### Aggregated dashboard (all projects)

```bash
pindex-gui
```

Opens `http://localhost:7841` — reads **all** registered project databases directly and shows:

- Token savings per project (bar chart)
- Indexed file and symbol counts
- Session history
- Average savings % across all projects
- **Graph** tab in the project detail: interactive file graph (force layout on a canvas; drag, zoom, pan, hover, click highlights neighbours). Nodes are the 150 most connected files (`/api/projects/:hash/graph?max=20..400`), colored by community, links weighted by calls and imports

The GUI refreshes automatically (default 15 seconds) and works even when no `pindex-server` is running. Use the slider in the header to adjust the refresh interval from 1–60 seconds.

**Dashboard features (both dashboards):**
- Real-time chart (Chart.js) of tokens used vs. estimated cost without index
- Per-tool breakdown: which tools are used most and how much they save
- Session comparison: side-by-side indexed vs. baseline A/B data
- REST API at `/api/sessions` and `/api/sessions/:id` for programmatic access

---

## Development

### Setup

```bash
git clone https://github.com/phash/PindeX.git
cd PindeX
npm install
```

### Build

```bash
npm run build        # compile src/ → dist/
npm run build:watch  # watch mode
```

### Tests

```bash
npm test               # run full test suite (vitest, pool: forks)
npm run test:watch     # watch mode
npm run test:coverage  # coverage report — threshold: 80%
```

> Tests use `pool: 'forks'` — required because `better-sqlite3` uses native bindings that cannot share a process with the vitest worker pool.

### Lint / Type-check

```bash
npm run lint   # tsc --noEmit (type errors only, no output files)
```

### Test structure

```
tests/
├── setup.ts              # global mocks (tree-sitter, chokidar, open)
├── helpers/              # createTestDb(), fixtures, test server
├── db/                   # schema, migrations, queries
├── indexer/              # parser, indexer, watcher
├── tools/                # one file per MCP tool + validation tests
├── monitoring/           # token-logger, Express server
├── cli/                  # project-detector, setup, daemon
└── integration/
    ├── mcp-server.test.ts   # MCP server wiring smoke tests
    └── doc-indexing.test.ts # full document + context memory workflow
```

---

## Project Structure

```
src/
├── index.ts                  # Entry point — MCP stdio server + FEDERATION_REPOS
├── server.ts                 # Tool registration (14 tools, Zod validation, FederatedDb)
├── types.ts                  # Shared TypeScript interfaces
│
├── db/
│   ├── schema.ts             # SQLite schema + FTS5 tables + triggers (v2)
│   ├── queries.ts            # Typed query helpers
│   ├── database.ts           # Connection management
│   └── migrations.ts         # Schema versioning (PRAGMA user_version)
│
├── indexer/
│   ├── index.ts              # Orchestrator — code + document file discovery
│   ├── parser.ts             # tree-sitter AST → symbols; text → doc chunks
│   ├── summarizer.ts         # LLM summaries (OpenAI-compatible API, concurrency-limited)
│   └── watcher.ts            # chokidar file watcher → auto-reindex
│
├── tools/                    # One file per MCP tool
│   ├── search_symbols.ts     # FTS5 symbol search — supports federated DBs
│   ├── get_symbol.ts
│   ├── get_context.ts
│   ├── get_file_summary.ts
│   ├── find_usages.ts
│   ├── get_call_path.ts
│   ├── get_dependencies.ts
│   ├── get_project_overview.ts  # federation-aware stats
│   ├── reindex.ts
│   ├── get_token_stats.ts
│   ├── start_comparison.ts
│   ├── search_docs.ts        # FTS5 across documents + context entries
│   ├── get_doc_chunk.ts      # retrieve specific document section(s)
│   ├── save_context.ts       # persist a fact/decision to context store
│   ├── get_session_memory.ts # query passive session observations
│   └── schemas.ts            # Zod schemas for runtime input validation
│
├── memory/                   # Passive session memory (v1.1+)
│   ├── ast-diff.ts           # AST diff engine — detects symbol changes
│   ├── observer.ts           # SessionObserver — hooks tool calls + FileWatcher
│   └── anti-patterns.ts      # AntiPatternDetector — dead-ends, thrashing, loops
│
├── monitoring/
│   ├── server.ts             # Express + WebSocket (per-project instance)
│   ├── token-logger.ts       # Per-call token logging ("without index" = per-tool multiplier in src/server.ts)
│   └── ui/                   # Dashboard HTML / CSS / Chart.js
│
├── gui/
│   ├── index.ts              # pindex-gui entry point
│   └── server.ts             # Aggregated Express app (reads all project DBs)
│
└── cli/
    ├── index.ts              # CLI router
    ├── init.ts               # initProject(), writeMcpJson()
    ├── setup.ts              # One-time setup (pindex setup)
    ├── daemon.ts             # Per-project PID-file daemon management
    └── project-detector.ts   # getPindexHome(), findProjectRoot(), GlobalRegistry
```

### Key implementation notes

- **ES Modules** — all relative imports use `.js` extensions (TypeScript ESM / NodeNext resolution).
- **FTS5 sync** — `symbols`, `documents`, and `context_entries` are all kept in sync by SQLite `AFTER INSERT/UPDATE/DELETE` triggers; no application-level bookkeeping needed.
- **Incremental reindexing** — MD5 hash per file; unchanged files are skipped for both code and document indexing.
- **Document chunking** — markdown splits at `#`/`##`/`###` heading boundaries; all other text files use fixed 50-line windows. Empty chunks are filtered out before storage.
- **Context memory** — `save_context` writes to `context_entries` keyed by `session_id`. Entries are never scoped to a single session — `search_docs` always searches the full history, enabling cross-session knowledge retrieval.
- **Live context** — `get_context` reads from disk at call time so it always returns the current file state, not a stale cache.
- **Testability** — `createMonitoringApp()` (returns the Express `app`) and `startMonitoringServer()` (binds the HTTP/WebSocket server) are separate functions so tests can mount the app without binding a port.
- **Per-project ports** — assigned deterministically as `7842 + (parseInt(hash.slice(0,4), 16) % 2000)` and stored in `registry.json` so they never change.
- **`pindex-gui` reads DBs directly** — no running server required; works as a standalone dashboard even when Claude Code is not open.
- **Migration** — `getPindexHome()` automatically renames `~/.mcp-indexer` → `~/.pindex` on first call if the old directory exists.
- **Passive session memory** — `SessionObserver` wires into every MCP tool handler and the `FileWatcher` at startup; no application code in tools needs to know about memory. Observations are linked to symbol names so the staleness engine can cross-reference them with the AST diff output on re-index.

---

## License

MIT
