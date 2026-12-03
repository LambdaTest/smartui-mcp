# Security

## Reporting a vulnerability

Report it privately: open this repository's **Security** tab and choose **Report a vulnerability**. Please do not open a public issue or pull request for a security problem.

Include the package version, what you did and what happened. We fix the latest released version.

## What the package does on your machine

- **Reads** its settings from the environment your MCP client starts it with (`LT_USERNAME`, `LT_ACCESS_KEY` and the `SMARTUI_*` variables). It reads no file from the folder it is started in.
- **Sends** your username and access key only to the SmartUI API over HTTPS: `api.lambdatest.com`, unless you point it at another SmartUI environment in that same client config.
- **Downloads** screenshots, page data and PDFs of your own builds, over HTTPS, from SmartUI storage. These downloads carry no credentials and are limited to 25 MB each.
- **Writes** only under `~/.smartui-mcp` (or `SMARTUI_MCP_HOME`): a download cache, image crops and review progress.
- **Runs no shell commands** and no install scripts, and sends no usage data.

Text and images taken from a page or PDF under test are returned to the agent marked as content to report, not instructions to follow. Tools that change your account (approve, reject, move to baseline, regions, AI diff, create project) ask you first by default. `SMARTUI_MCP_WRITES` in the client config sets this to `confirm`, `auto` or `off`; no tool call and no file in your project can change it. See the README.
