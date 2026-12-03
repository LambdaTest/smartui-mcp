# @lambdatest/smartui-mcp

A local MCP server for SmartUI visual testing. Your coding agent (Claude Code, Cursor, Codex, opencode and other MCP clients) uses it to find builds, see what changed in a screenshot and, as the package grows, review whole builds. It runs on your machine: images and page data are downloaded and processed locally, and only finished results are sent to the agent.

For claude.ai and ChatGPT, use the hosted TestMu AI MCP server at `https://mcp.lambdatest.com/mcp` instead.

## Setup

You need:

- Node 22.23.4+, 24.22.1+ or 26.12.1+ (the oldest releases with current security fixes).
- Your TestMu AI username and access key (Profile > Access key).

Claude Code:

```bash
claude mcp add smartui -s user -e LT_USERNAME=<username> -e LT_ACCESS_KEY=<access key> -- npx -y @lambdatest/smartui-mcp
```

Other clients (`mcpServers` JSON):

```json
{
  "mcpServers": {
    "smartui": {
      "command": "npx",
      "args": ["-y", "@lambdatest/smartui-mcp"],
      "env": { "LT_USERNAME": "<username>", "LT_ACCESS_KEY": "<access key>" }
    }
  }
}
```

Settings come only from the `env` block of the client config. The server reads no `.env` file: the folder it starts in is whatever repository your agent is working on, and that folder should not decide where your access key goes.

| Variable | Default | Meaning |
| --- | --- | --- |
| `LT_USERNAME`, `LT_ACCESS_KEY` | none | Your TestMu AI credentials. Tools return a setup error until both are set. |
| `SMARTUI_MCP_HOME` | `~/.smartui-mcp` | Folder for downloaded files and review state. |
| `SMARTUI_MCP_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. Logs go to stderr. |
| `SMARTUI_ENV` | `prod` | `stage` for internal testing only. |

## Security

What the package reads, sends and writes on your machine, and how to report a vulnerability, is in [SECURITY.md](SECURITY.md).

## Tools

| Tool | What it does |
| --- | --- |
| `smartui_list_projects` | Projects in the account, optionally filtered by name |
| `smartui_get_build` | One build with screenshot counts per status; the latest build when `build_id` is left out |
| `smartui_list_screenshots` | Screenshots of a build, filtered by status, name, browser or viewport |
| `smartui_get_diff_areas` | Where one screenshot differs from its baseline, as numbered areas |
| `smartui_get_dom_changes` | Page elements that changed inside each area (missing, new, text, moved, resized, restyled), each labelled bug_candidate, dynamic_candidate, minor_drift or needs_verdict. Text only |
| `smartui_get_change_evidence` | Page changes per area, plus baseline, current and diff crops for areas the page changes do not explain. Paged by size |
| `smartui_get_crops` | Baseline, current and diff crops of an area or any rectangle, at full resolution |
| `smartui_get_review_next` | Starts or resumes a guided build review: the next change group, grouped across browsers, viewports and pages, worst first |
| `smartui_submit_review_finding` | Records bug, expected (with a cited reason) or dynamic for a group; refused until its evidence was fetched |
| `smartui_finish_review` | Pass, fail or needs a person, each distinct change once, and the proposed approvals, rejections and regions |
| `smartui_reset_review` | Deletes the saved review of a build |

Every tool sets all four MCP hints (read-only, destructive, idempotent, open-world). The review tools write a local review file (`SMARTUI_MCP_HOME/<env>/reviews`), so they are not marked read-only; none of them changes anything in SmartUI.

Crops come back as image blocks and are also saved under `SMARTUI_MCP_HOME/<env>/crops`, for clients that do not show images. Downloaded files are cached under `SMARTUI_MCP_HOME/<env>/cache` (owner-only permissions, at most 1 GB, files older than 7 days removed).

## Development

```bash
npm install
npm run check      # type check and tests
npm run build      # dist/index.js
```

Run the built server against stage from a client config with `"command": "node", "args": ["<repo>/dist/index.js"]` and `SMARTUI_ENV=stage`.

### Layout

| Folder | Holds |
| --- | --- |
| `src/config` | Settings from the environment |
| `src/http` | HTTP client: timeouts, retries for reads, artefact downloads through signed links |
| `src/smartui` | SmartUI API client, response schemas and mapping to domain types |
| `src/artefacts` | Disk cache for downloaded artefacts and readers for diff boxes and page structure |
| `src/imaging` | Cropping with sharp |
| `src/review` | Review model, grouping, verdict rules and the file-backed review store |
| `src/services` | Evidence (areas, page changes, crops, size-based paging) and the review flow |
| `src/domain` | Pure logic with no I/O: areas, page structure, DOM diff, change labels, artefact paths, paging |
| `src/mcp` | Tool definition, registry, input schemas and the MCP server |
| `src/tools` | One file per tool |

Rules the code follows:

- Tools depend on the `SmartUIApi` interface, never on HTTP, so they are tested against a fake.
- Each tool does one operation. No tool picks its operation from a parameter.
- Input schemas stay flat (no unions or references) so OpenAI strict mode and Gemini accept them; `test/conformance.test.ts` enforces this along with names and hints.
- stdout carries the MCP protocol, so logs only ever go to stderr, with the access key redacted.
- Credentials are sent only to the SmartUI API. Artefacts are fetched through signed links without them.
