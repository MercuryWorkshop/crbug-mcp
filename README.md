# crbug-mcp

Look up public Chromium bugs, search Gerrit changes, and read Gitiles history. Use the stdio MCP server or the `crbug` command. Both require Node.js 22 or later.

## Run from Git

Install Git if it isn't already available. Replace `OWNER` with the GitHub account and `REF` with a tag or commit that contains the server. `npx` fetches the package from Git and starts the server.

```sh
opencode mcp add crbug-mcp -- npx -y \
  --package 'git+https://github.com/OWNER/crbug-mcp.git#REF' crbug-mcp
```

Run this in the project where you want to use the server. Add `--global` before `--` to use it in every project. You can also put the command in `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "crbug-mcp": {
        "type": "local",
        "command": [
          "npx", "-y",
          "--package", "git+https://github.com/OWNER/crbug-mcp.git#REF",
          "crbug-mcp"
        ]
      }
    }
  }
}
```

## Run from a download

To distribute the server without requiring Git, run `npm pack` and upload the `.tgz` it creates to a release or other HTTPS host. Use the direct download URL in place of the Git URL:

```sh
opencode mcp add crbug-mcp -- npx -y \
  --package 'https://example.com/crbug-mcp-0.1.0.tgz' crbug-mcp
```

## Run from a checkout

Run `npm ci` in the checkout. Register the server using its absolute path:

```sh
opencode mcp add crbug-mcp -- node /absolute/path/to/crbug-mcp/server.js
```

Run `node cli.js --help` from the checkout to see the CLI commands. Set `CRBUG_CACHE` to change where the CLI and server cache responses.

## Web search

Issue search uses `opencode api` to reach the running OpenCode service and use its selected provider. If the command is missing, the request fails, or OpenCode returns no matching links, `crbug-mcp` tries Tavily and then DuckDuckGo Lite. Lookups by issue number or URL go straight to Buganizer.

## Tools

| Tool | Result |
| --- | --- |
| `get_issue` | Public Buganizer issue details, including the description, links, and reward when present. |
| `search_issues` | Keyword search via OpenCode, with Tavily and DuckDuckGo Lite as fallbacks. |
| `search_changes` | Matching Chromium Gerrit changes. |
| `get_patch` | Commit message and current diff for a Gerrit change, with an optional file filter. |
| `for_issue` | Issue details, related issues, and candidate merged changes. |
| `search_history` | Gerrit changes and recent Gitiles commits, with optional diff and issue searches. |
