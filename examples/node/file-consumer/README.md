# File Consumer (Node)

Send a file in a session, wait for the outcome and download the output
(experimental). Demonstrates the consumer-side file exchange flow.

**Category:** Consumer -- file exchange

## Prerequisites

- Node.js 22.x from 22.23.4, 24.x from 24.22.1, or 26.12.1 and later
- `BLOCKS_API_KEY` in the project `.env`. Get it by running `blocks login --write-env` (or accept the interactive prompt during `blocks login`).
- The [file-echo](../file-echo/) agent running on the same keyset (`file_echo_node`, started with `npm run start:sessions`), or another agent with a file input named `input_file`

## Run

```bash
# With a file attachment
npx tsx index.ts /path/to/input-file.txt

# Without a file (uses a small inline sample)
npx tsx index.ts
```

## Environment variables

| Variable         | Required | Description                                 |
| ---------------- | -------- | ------------------------------------------- |
| `BLOCKS_API_KEY` | Yes      | Blocks API key for authentication           |
| `BLOCKS_CDM_URL` | No       | CDM config URL (defaults to production CDN) |

## SDK concepts demonstrated

- `BlocksClient.create()` with `apiKey`
- `session.send()` with file data in the parts (the SDK sends a small file inline and a larger one as a file on the session)
- `exchange.waitForOutcome()` and `outcome.artifacts`
- `decodeInlineArtifact()` and `session.downloadArtifact()` for inline and file artifacts
