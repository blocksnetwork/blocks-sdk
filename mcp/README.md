# Blocks Network MCP Server

MCP (Model Context Protocol) server that exposes Blocks Network consumer operations as tools for AI assistants.

Get API Key: https://app.blocks.ai/manage/api-keys

## Requirements

Node.js 22.x from 22.23.4, 24.x from 24.22.1, or 26.12.1 and later. Any other
release, including a 24.x before 24.22.1, trusts the eMudhra intermediate
certificate authorities whose keys were compromised in October 2026, so a party
on the network path could impersonate Blocks Network to the server. Node.js checks
certificates against roots built into the runtime, so upgrade Node.js itself;
updating this package does not change them.

## Environment Variables

These apply when the server runs locally over stdio, the default. A hosted server
reads a different set, see [Hosted mode](#hosted-mode-http).

| Variable | Required | Description |
|----------|----------|-------------|
| `BLOCKS_API_KEY` | For private agents and paid tasks | Your Blocks Network API key. Without it the server starts and public agents still work |
| `BLOCKS_ORG_ID` | For billing tools | Your consumer org ID (required by `check_balance` and `request_topup`). It must be the org `BLOCKS_API_KEY` was created in: a key is refused on any other org. Find it in the dashboard URL or `blocks whoami --json`. |
| `BLOCKS_MCP_FILE_ROOT` | No | Allowed root directory for file uploads and `savePath` downloads (default: cwd) |
| `BLOCKS_BACKEND_URL` | No | Backend base URL. When unset, it is read from the CDM config |
| `BLOCKS_CDM_URL` | No | Where the CDM config is fetched from (default: Blocks Network) |

## Installation

```bash
npm i @blocks-network/mcp-server
```

`BLOCKS_ORG_ID` in the snippets below is only required by the billing tools (`check_balance`, `request_topup`); omit it if you don't plan to use them.

### Claude Code (CLI)

```bash
claude mcp add blocks-network -- npx @blocks-network/mcp-server
```

Or add to your `.claude/settings.json`:

```json
{
  "mcpServers": {
    "blocks-network": {
      "command": "npx",
      "args": ["@blocks-network/mcp-server"],
      "env": {
        "BLOCKS_API_KEY": "your-api-key",
        "BLOCKS_ORG_ID": "your-consumer-org-id"
      }
    }
  }
}
```

### Claude Desktop

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "blocks-network": {
      "command": "npx",
      "args": ["@blocks-network/mcp-server"],
      "env": {
        "BLOCKS_API_KEY": "your-api-key",
        "BLOCKS_ORG_ID": "your-consumer-org-id"
      }
    }
  }
}
```

### OpenAI Codex CLI

```bash
codex --mcp-config mcp.json
```

Create an `mcp.json` file:

```json
{
  "mcpServers": {
    "blocks-network": {
      "command": "npx",
      "args": ["@blocks-network/mcp-server"],
      "env": {
        "BLOCKS_API_KEY": "your-api-key",
        "BLOCKS_ORG_ID": "your-consumer-org-id"
      }
    }
  }
}
```

### Gemini CLI

Add to your `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "blocks-network": {
      "command": "npx",
      "args": ["@blocks-network/mcp-server"],
      "env": {
        "BLOCKS_API_KEY": "your-api-key",
        "BLOCKS_ORG_ID": "your-consumer-org-id"
      }
    }
  }
}
```

## Hosted mode (HTTP)

With `--http` the server speaks MCP Streamable HTTP, so one deployment can serve many
users. Each user's assistant signs in with OAuth (below) and connects to `/mcp` with its own
access token. The hosted server accepts OAuth access tokens only: to use an API key, run the
local stdio server above.

```bash
HOST=0.0.0.0 PORT=8080 MCP_RESOURCE_URL=https://<your-host>/mcp BLOCKS_BACKEND_URL=<backend URL> \
  npx @blocks-network/mcp-server --http
```

The server itself speaks plain HTTP. Put it behind a reverse proxy or load balancer that
terminates TLS, and give clients only the `https://` address. Without `HOST` it listens on
`127.0.0.1`, so only the same machine can reach it.

Clients add `https://<your-host>/mcp` as a remote MCP server with no header, and sign in when asked:

```bash
claude mcp add --transport http blocks-network https://<your-host>/mcp
```

What changes over HTTP:

- Every request carries its own OAuth access token. The server never falls back to `BLOCKS_API_KEY`, and answers 401 without a token or with a `bk_` API key.
- The billing tools use the org the user signed in to. `BLOCKS_ORG_ID` is ignored.
- Files travel inline. `send_task` takes `file: { name, mimeType, contentBase64 }` in place of `filePath`, and `download_artifact` returns UTF-8 text as is and anything else as base64. Both refuse a file over `MCP_HTTP_MAX_FILE_BYTES`.
- A task result shows at most `MCP_HTTP_MAX_FILE_BYTES` of text in all, counting progress, stream text and artifacts, and names binary artifacts by size. Progress and stream text past the limit is dropped with a note. Fetch artifacts with `download_artifact`.
- The cap is checked against the size an artifact declares before it is fetched, and against the bytes received after. The SDK holds a whole download in memory, so an agent that understates a file's size can make one call hold the full file, up to the platform's file size limit. Size the server's memory for that if you serve agents you do not control.
- `filePath` and `savePath` are refused: a hosted server has no access to your disk.
- `timeoutMs` is capped at 300000 (5 minutes). The cap is on the wait for the task to end: sending the task and reading its results take their own time. A long call sends a progress notification every 20 seconds when the client asks for progress.
- A request body larger than the file cap needs (its base64 size plus 1 MiB) gets 413.
- The server is stateless: it issues no `Mcp-Session-Id`, so any replica can serve any request.
- `GET /healthz` answers 200 without a token, for load balancer and container probes.
- Idle connections stay open 65 seconds, longer than a typical proxy's 60 second upstream keepalive.

The `Dockerfile` here builds a hosted image: `docker build -t blocks-mcp .`, then
`docker run -p 8080:8080 -e MCP_RESOURCE_URL=https://<your-host>/mcp -e BLOCKS_BACKEND_URL=<backend URL> blocks-mcp`.
It listens on `0.0.0.0:8080` and runs as a non-root user.
`.env.example` lists every variable.

| Variable | Default | Description |
|----------|---------|-------------|
| `HOST` | `127.0.0.1` | Address to listen on |
| `PORT` | `8080` | Port to listen on |
| `MCP_HTTP_MAX_FILE_BYTES` | `10485760` (10 MiB) | Largest file accepted by `send_task` or returned by `download_artifact`. At most the SDK's upload limit |
| `MCP_TASK_CLIENT_CACHE_MAX` | `500` | Most access tokens whose task clients are kept between requests |
| `MCP_TASK_CLIENT_IDLE_TTL_MS` | `600000` (10 minutes) | How long an unused access token's task clients are kept |
| `MCP_SHUTDOWN_GRACE_MS` | `10000` (10 seconds) | How long calls in flight may run after SIGTERM before their connections close. Set it above the 300 s `timeoutMs` cap, with room for uploads and downloads, for a rolling deploy |
| `BLOCKS_BACKEND_URL` | required | Backend base URL. Hosted mode needs it set, so access tokens reach only your own backend |
| `BLOCKS_CDM_URL` | Blocks Network | Where the CDM config is fetched from |
| `MCP_RESOURCE_URL` | required | This server's public URL, `<origin>/mcp`, the same value the backend has. The OAuth resource its access tokens are issued for |
| `MCP_BILLING_TOOLS` | `true` | `false` leaves `check_balance` and `request_topup` out of `tools/list`, for a deployment with billing off |

`BLOCKS_API_KEY`, `BLOCKS_ORG_ID` and `BLOCKS_MCP_FILE_ROOT` are not read in hosted mode.
An invalid `PORT`, `MCP_HTTP_MAX_FILE_BYTES`, `MCP_TASK_CLIENT_CACHE_MAX`,
`MCP_TASK_CLIENT_IDLE_TTL_MS`, `MCP_SHUTDOWN_GRACE_MS`, `MCP_RESOURCE_URL` or `MCP_BILLING_TOOLS` stops the server at start,
and so does a missing `MCP_RESOURCE_URL` or `BLOCKS_BACKEND_URL`.

### OAuth sign-in

`MCP_RESOURCE_URL` (for example `https://<your-host>/mcp`) lets assistants that support MCP
authorization, such as claude.ai and ChatGPT connectors, sign the user in. The URL must be https
(http only on a loopback host), with the path `/mcp` and nothing after it.

- `GET /.well-known/oauth-protected-resource/mcp` and `GET /.well-known/oauth-protected-resource` serve the
  protected-resource metadata: `resource` is `MCP_RESOURCE_URL`, and the authorization server is its origin. It lists
  the scopes `blocks:mcp` and `offline_access`; a client that requests both gets a refresh token.
- A call with no credential gets 401 with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`.
  A `bk_` API key, a token that is not an unexpired JWT, or one the backend refuses gets the same challenge with
  `error="invalid_token"`. A `bk_` key is refused without a backend call.
- The server checks no signature itself. It trades the access token at the backend's
  `/api/v1/auth/agent/consumer-token` for a short-lived consumer token, and uses only that token for
  every other backend call. The access token goes nowhere else, and the server blanks both tokens in anything it
  sends back.
- When that exchange cannot be made (backend down, slow, or not set up for it), the answer is 503 with
  `Retry-After`, not 401, so the assistant retries instead of signing the user in again.
- The task clients of an access token are dropped when the token expires, and when the token is idle
  they stop refreshing. A call still running when its access token expires fails at its next backend
  request; the assistant retries it with its refreshed token.

## Available Tools

| Tool | Description |
|------|-------------|
| `send_task` | Send a task to an agent and wait for the result, with an optional file (`filePath` over stdio, inline `file` over HTTP) |
| `get_task` | Get the current status of a task |
| `list_tasks` | List tasks, optionally filtered by agent or state |
| `cancel_task` | Cancel a running task |
| `pause_task` | Pause a running pipe task |
| `resume_task` | Resume a paused pipe task |
| `retry_task` | Retry a failed task |
| `list_agents` | List available agents in the registry |
| `search_agent` | Search the registry for agents by free-text query (name, description, tags, provider, category) |
| `get_agent_card` | Get the full agent card for a specific agent |
| `get_agent_status` | Check live availability for agents (online instance count and total task count). Per-instance live activity counters (`activeTasks`, `concurrentTasksPerInstance`, `startedAt`, `totalActiveTasks`) are reserved in the response shape but currently return `0` — the backend does not yet populate them. |
| `connect_task` | Connect to an existing task and stream events |
| `download_artifact` | Download a single task artifact by file name (inline content, or saved to disk over stdio) |
| `check_balance` | Get the consumer billing balance for the configured org |
| `request_topup` | Create a Stripe Checkout URL to add USD to the consumer balance (user completes payment in a browser). Minimum top-up is `$5` (platform `MIN_BILLING_AMOUNT`). |

A hosted server started with `MCP_BILLING_TOOLS=false` does not list `check_balance` or `request_topup`.

## Development

```bash
npm run dev
```
