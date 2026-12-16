# @lambdatest/smartui-mcp

A local MCP server for SmartUI visual testing. Your coding agent (Claude Code, Cursor, Codex, opencode and other MCP clients) uses it to find builds, see what changed in a screenshot and, as the package grows, review whole builds. It runs on your machine: images and page data are downloaded and processed locally, and only finished results are sent to the agent.

For claude.ai and ChatGPT, use the hosted TestMu AI MCP server at `https://mcp.lambdatest.com/mcp` instead.

## Setup

You need:

- Node 22.23.4+, 24.22.1+ or 26.12.1+ (the oldest releases with current security fixes).
- Your TestMu AI username and access key (Profile > Access key).

Claude Code:

```bash
claude mcp add smartui -s user -e LT_USERNAME=<username> -e LT_ACCESS_KEY=<access key> -- npx -y @lambdatest/smartui-mcp@0.2.1
```

Other clients (`mcpServers` JSON):

```json
{
  "mcpServers": {
    "smartui": {
      "command": "npx",
      "args": ["-y", "@lambdatest/smartui-mcp@0.2.1"],
      "env": { "LT_USERNAME": "<username>", "LT_ACCESS_KEY": "<access key>" }
    }
  }
}
```

The version is pinned on purpose: this server holds your access key, so a new release should reach your machine when you choose it, not the moment it is published. To update, change the version in that line.

Settings come only from the `env` block of the client config. The server reads no `.env` file: the folder it starts in is whatever repository your agent is working on, and that folder should not decide where your access key goes.

| Variable | Default | Meaning |
| --- | --- | --- |
| `LT_USERNAME`, `LT_ACCESS_KEY` | none | Your TestMu AI credentials. Unless both are set, production at the default API address reads the login that `smartui login` stores in `~/.testmuai/smartui/credentials.json`. Tools return a setup error until one of the two gives both. |
| `SMARTUI_MCP_HOME` | `~/.smartui-mcp` | Folder for downloaded files and review state. An absolute path (a leading `~` is expanded) to a folder of its own; `/` and your home folder are refused. |
| `SMARTUI_MCP_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. Logs go to stderr. |
| `SMARTUI_MCP_INLINE_IMAGES` | `auto` | `auto` sends image crops inline to clients known to show them and file paths to the rest; `always` and `never` force one or the other. |
| `SMARTUI_MCP_WRITES` | `confirm` | `confirm`, `auto` or `off`: whether changes to your account ask you first. See below. |

## Migrating from Percy or Applitools

The TestMu AI migration skills convert a suite's Percy or Applitools calls, config and CI to SmartUI, and use this server for the setup steps and to check the first build. In Claude Code:

```
/plugin marketplace add LambdaTest/agent-skills
/plugin install testmu-migrations@testmu-agent-skills
```

In other agents: `npx agentskillsforall add https://github.com/LambdaTest/agent-skills.git --skill percy-migration-skill` (or `applitools-migration-skill`).

## Changes to your account

Five tools change something in SmartUI: `smartui_set_screenshot_status` (approve, reject, or approve and move to the baseline), `smartui_edit_region` (add or remove a region), `smartui_run_ai_diff` (it can spend AI credits), `smartui_ai_summary_action` (generate, group approve or reject, AI ignore rules) and `smartui_create_project`. Everything else only reads, or keeps review progress on your machine.

`SMARTUI_MCP_WRITES` decides how those five behave:

| Value | What happens |
| --- | --- |
| `confirm` (default) | You are asked before every change, with the action spelled out: which screenshots, which build, what it does. Nothing changes unless you accept. |
| `auto` | Changes run as soon as the agent calls the tool. For people who accept that risk, and for runs with nobody to answer (CI, headless sessions). |
| `off` | The five tools are not offered at all. The agent can review and report, never change. |

How you are asked depends on your client. Where the client can show a question from the server (Claude Code does), you get a prompt to accept or decline, and the agent cannot answer it for you. Where it cannot, the tool changes nothing and returns `confirmation_required`; the agent shows you the action and repeats the call with a one-time id only after you agree. That second form relies on the agent asking you, so use `off` if you need a hard guarantee on such a client.

In a run with nobody to answer, `confirm` declines every change. Use `auto` there.

What a change does and does not do, in every mode:

- Only the screenshots named in the question are changed. Ones that arrive in the build afterwards are left alone.
- A screenshot someone has already approved or rejected is left as it is, and the result says so. Pass `include_decided` to change it anyway; the question then says how many decisions it overturns.
- A build that is still running cannot be approved, rejected or moved to the baseline.
- One call changes at most 1,000 screenshots, sent in requests of 100. If a later request fails, the result says how far it got instead of failing as a whole.
- In `confirm` mode on a client that cannot show a question, a change to a whole build or a whole document is refused. Name the screenshots instead.
- A region that covers the same place as one already saved is refused, so a repeated call cannot stack duplicates.
- A change that was sent but could not be read back is reported as sent and unconfirmed, never as a failure, so it is not sent twice.

To switch, set the variable in the `env` block of the server in your MCP client config and restart the client:

```bash
claude mcp add smartui -s user -e LT_USERNAME=<username> -e LT_ACCESS_KEY=<access key> -e SMARTUI_MCP_WRITES=auto -- npx -y @lambdatest/smartui-mcp@0.2.1
```

```json
"env": { "LT_USERNAME": "<username>", "LT_ACCESS_KEY": "<access key>", "SMARTUI_MCP_WRITES": "auto" }
```

Only that config can change it. The agent has no tool for it, and no file in your project is read. The agent is told which mode is on and how to change it, so you can ask it.

## Security

What the package reads, sends and writes on your machine, and how to report a vulnerability, is in [SECURITY.md](SECURITY.md).

## Tools

| Tool | What it does |
| --- | --- |
| `smartui_list_projects` | Projects in the account, most recently updated first, with each one's `updated_at`; optionally filtered by name or project id |
| `smartui_get_build` | One build with screenshot counts per status (the latest when `build_id` is left out), or the most recent builds with `last` |
| `smartui_list_screenshots` | Screenshots of a build, filtered by status, name, browser or viewport |
| `smartui_get_diff_areas` | Where one screenshot differs from its baseline, as numbered areas |
| `smartui_get_dom_changes` | Page elements that changed inside each area (missing, new, text, moved, resized, restyled), each with a label |
| `smartui_get_change_evidence` | Page changes per area, plus baseline, current and diff crops for areas the page changes do not explain |
| `smartui_get_crops` | Baseline, current and diff crops of an area or any rectangle, at full resolution |
| `smartui_get_dom` | The page elements of a screenshot, listed or searched by text, tag, id, class or rectangle |
| `smartui_get_screenshot_history` | How a screenshot and its elements looked in the 3 (at most 5) builds before this one, and whether each element differs every build, only in this one, or sometimes |
| `smartui_get_review_next` | Starts or resumes a review, and is the way to see what changed in a build or summarise it. Uses the build's AI summary (overview, risk score, groups) when one is stored, and groups the page changes itself otherwise |
| `smartui_submit_review_finding` | Records bug, expected (with a cited reason) or dynamic for a group |
| `smartui_finish_review` | Pass, fail or needs a person, each distinct change once, and the actions it proposes |
| `smartui_get_screenshot_regions` | The regions saved on a screenshot, with their type (ignore, select, ignore_colors, layout, floating) |
| `smartui_propose_regions` | Regions that would stop a change from being flagged again, with selectors and how to apply each |
| `smartui_get_ai_diff` | The stored Visual AI description of a screenshot's changes; spends nothing |
| `smartui_get_setup_guide` | Steps to add SmartUI to a project, for Playwright, Selenium, Cypress, Puppeteer, WebdriverIO or a plain list of URLs |
| `smartui_clean_local_files` | Deletes local crops, finished reviews and the download cache, or the saved review of one build |
| `smartui_set_screenshot_status` | Approve, reject, or approve and move screenshots to the baseline |
| `smartui_edit_region` | Add or remove a region: ignore, select, ignore_colors (colour-only changes not flagged), layout (structure only; screenshots with page structure, such as web and PDF) or floating (content may move by `float_by` pixels); `all_browsers` also saves a pixel region on every other browser at the same viewport |
| `smartui_run_ai_diff` | Asks Visual AI to describe a screenshot's changes; can spend AI credits |
| `smartui_ai_summary_action` | One action on a build's AI summary: generate it (spends AI credits), approve or reject a group, make an AI ignore rule from a group or a change, undo, delete a rule, list the rules |
| `smartui_create_project` | Creates a SmartUI project |
| `smartui_check_setup` | Whether the credentials are set and accepted, the environment and API host, the write mode, and whether the Node.js version is supported |

The server also offers two resources, `smartui://guide` and `smartui://dom-fields`, for clients that attach reference text.

Every tool sets all four MCP hints (read-only, destructive, idempotent, open-world). The review tools write a local review file under `SMARTUI_MCP_HOME`, so they are not marked read-only; none of them changes anything in SmartUI.

Crops come back as image blocks and are also saved under `SMARTUI_MCP_HOME`, for clients that do not show images.

What is kept on disk, all under `SMARTUI_MCP_HOME` with owner-only permissions:

| Kept | Limit |
| --- | --- |
| Downloaded files | 1 GB and 7 days; the size limit is applied again after every 64 MB written, so it can be exceeded by that much in between |
| Image crops | 7 days and 512 MB, oldest removed first; crops of a review that is still open are kept regardless |
| Review files | Finished reviews for 30 days; open reviews until they are finished or deleted |

Old files are removed when the server starts and about every ten minutes while it is used. `smartui_clean_local_files` removes them on request. Deleting the saved review of one build asks you first when it holds findings, in every write mode.

## Development

```bash
npm install
npm run check      # type check and tests
npm run build      # dist/index.js
```

Run the built server from a client config with `"command": "node", "args": ["<repo>/dist/index.js"]`.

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

## Licence

MIT. See [LICENSE](LICENSE). The licences of the bundled dependencies are in `dist/THIRD_PARTY_LICENSES.txt`.
