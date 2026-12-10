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

Install dependencies in the checkout. Register the server using its absolute path:

```sh
npm ci
opencode mcp add crbug-mcp -- node /absolute/path/to/crbug-mcp/server.js
```

## Usage

Run these commands from the checkout:

```sh
# Read a public issue as JSON.
node cli.js get 447361042 --json

# Search for public issues by keyword.
node cli.js search 'DevTools source maps' --limit 5

# Read the full conversation, oldest first.
node cli.js comments 447361042

# List an issue's public attachments and download one by ID.
node cli.js attachments 447361042
node cli.js download-attachment 447361042 69616837 --output attachment.txt

# Find merged Gerrit changes by commit subject.
node cli.js patches 'subject:"Roll Chrome Mac Arm PGO Profile"' --limit 5

# Read the commit message and diff for a Gerrit change.
node cli.js patch 8949101

# Look up an issue and find related issues and changes.
node cli.js for-issue 41486524

# Search Gerrit and recent Gitiles commits.
node cli.js history 'Roll Chrome' --scan 100 --limit 5
```

Keyword search uses OpenCode's selected provider first, then tries Tavily and DuckDuckGo Lite. Issue lookups go straight to Buganizer.

Downloads refuse to overwrite existing files. Omit `--output` to write the file to stdout. Run `node cli.js <command> --help` for more options. Set `CRBUG_CACHE` to change where the CLI and server cache responses.

## MCP tools

| Tool | Result |
| --- | --- |
| `get_issue` | Public Buganizer issue details, including the description, links, and reward when present. |
| `list_comments` | Full conversation with comment text and attachment details, oldest first. |
| `list_attachments` | Names, sizes, download URLs, and MCP resource URIs for public attachments. |
| `search_issues` | Keyword search via OpenCode, with Tavily and DuckDuckGo Lite as fallbacks. |
| `search_changes` | Matching Chromium Gerrit changes. |
| `get_patch` | Commit message and current diff for a Gerrit change, with an optional file filter. |
| `for_issue` | Issue details, related issues, and candidate merged changes. |
| `search_history` | Gerrit changes and recent Gitiles commits, with optional diff and issue searches. |

To read an attachment, use the `resource_uri` from `list_attachments`. For files larger than 4 MiB, use the download URL. Restricted attachments require an authorized account in the tracker.
