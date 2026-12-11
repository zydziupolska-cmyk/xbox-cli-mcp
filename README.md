# xbox-cli-mcp
[![Glama MCP server](https://glama.ai/mcp/servers/zydziupolska-cmyk/xbox-cli-mcp/badges/score.svg)](https://glama.ai/mcp/servers/zydziupolska-cmyk/xbox-cli-mcp)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/zydziupolska-cmyk/xbox-cli-mcp)
An MCP server for the [XBOX CLI](https://github.com/xbox/cli). It gives Claude, Cursor, VS Code and any other MCP client safe access to Partner Center (games, sandboxes, playtests, test accounts), XBOX services configuration and PlayFab.

> Unofficial community project. It is not affiliated with or endorsed by Microsoft. XBOX is a trademark of Microsoft.

**Read-only by default.** Agents can look around freely. To make changes, you have to opt in. Even then, the server refuses changes that can't be undone (creating a game or sandbox, publishing to RETAIL, …) unless you opt in a second time.

## Why use this instead of letting an agent run `xbox` in a shell?

The XBOX CLI acts with your permissions, which usually means admin rights on production titles. The CLI's docs point out that it [can't tell whether a person approved a change](https://github.com/xbox/cli/blob/main/docs/cli-for-agents.md#approving-changes), because the confirmation is passed on the same command line. This server puts an approval layer in front of it:

| | Shell access | xbox-cli-mcp |
| --- | --- | --- |
| Reads and changes are separate tools | ✗ | ✓ `xbox_read` (readOnlyHint) and `xbox_change` (destructiveHint), so your client can auto-approve reads and ask about changes |
| Changes off by default | ✗ | ✓ `XBOX_MCP_MODE=read-only` |
| Irreversible commands blocked | ✗ | ✓ unless `XBOX_MCP_MODE=full` |
| `--confirm` can't slip in through args | ✗ | ✓ only via `confirm: true` |
| RETAIL / CERT / title-wide publishes detected | ✗ | ✓ also when `--sandbox-id` is missing and a saved default might point at RETAIL |
| `playfab api` classified by operation | ✗ | ✓ `Get*`, `List*` and `Search*` read; everything else is a change |
| Exit code 3 ("outcome unknown") explained | ✗ | ✓ tells the agent to read the state instead of retrying |
| Audit log of every change, Partner Center and XBOX services included | PlayFab only | ✓ JSONL, with request bodies redacted |
| Always `--no-input` and JSON output | You have to remember | ✓ |

## Requirements

- Node.js 20+
- The XBOX CLI, installed and on your PATH: `winget install XBOX.cli` on Windows, or the [install script](https://github.com/xbox/cli/blob/main/docs/installation.md) on macOS and Linux
- For Partner Center and XBOX services commands: a Microsoft account that is a user of a Partner Center seller.
- For PlayFab commands: a Microsoft account with Admin permission on the PlayFab title. **No Partner Center seller is needed** for PlayFab (tested, see below), and a PlayFab developer account is free.

## Install

No install step is needed: MCP clients run it with `npx`.

### Claude Code

```bash
claude mcp add xbox -- npx -y xbox-cli-mcp
# allow changes:
claude mcp add xbox -e XBOX_MCP_MODE=write -- npx -y xbox-cli-mcp
# native Windows: npx has to go through cmd
claude mcp add xbox -- cmd /c npx -y xbox-cli-mcp
```

### Claude Desktop, Cursor, VS Code (`mcpServers` JSON)

```json
{
  "mcpServers": {
    "xbox": {
      "command": "npx",
      "args": ["-y", "xbox-cli-mcp"],
      "env": { "XBOX_MCP_MODE": "read-only" }
    }
  }
}
```

On Windows, use `"command": "cmd"` and `"args": ["/c", "npx", "-y", "xbox-cli-mcp"]`.

In Claude Desktop, open the config file from **Settings → Developer → Edit Config**. If you don't see that, use the app menu: **Developer → Open App Config File** (needed for the Microsoft Store version, which keeps its settings in a different folder). Add the `mcpServers` block next to the keys already in the file, then **Developer → Reload MCP Configuration** and start a new chat. The server shows up under **+ → Connectors**.

### From source

```bash
git clone https://github.com/zydziupolska-cmyk/xbox-cli-mcp && cd xbox-cli-mcp
npm install && npm run build   # then point your client at dist/index.js
```

Sign in once with `xbox auth login` in a terminal, or have the agent call `xbox_auth_login`. Either way, a browser window opens.

## Modes

| `XBOX_MCP_MODE` | Reads | Changes | Irreversible changes |
| --- | --- | --- | --- |
| `read-only` (default) | ✓ | ✗ (`xbox_change` refuses and says how to enable it) | ✗ |
| `write` | ✓ | ✓ | ✗ |
| `full` | ✓ | ✓ | ✓ |

The server treats these commands as irreversible, following the CLI's [safety docs](https://github.com/xbox/cli/blob/main/docs/safety.md):

- `game create`, `sandbox create`, `xbl business-partner create`, `xbl relying-party create`
- `xbl web-service certificate create`, `xbl binding create|delete`, `playfab privacy export`
- `xbl config publish` to RETAIL, CERT, CERT.DEBUG, ALL or HIDDEN, with `--scope title|account`, across sandboxes, or without an explicit `--sandbox-id`

## Tested on a real account

December 2026, Windows, Claude Desktop (Microsoft Store version), the XBOX CLI from `winget`, a personal Microsoft account with a free PlayFab title and no Partner Center seller.

| Check | Result |
| --- | --- |
| Sign-in status and browser sign-in (`xbox_auth_status`, `xbox_auth_login`) | ✓ |
| CLI help (`xbox_help`) | ✓ |
| `xbox_classify` on `xbl config publish --sandbox-id RETAIL` | ✓ irreversible, needs `full`, command line shown with `--no-input` and no `--confirm` |
| `xbox_change` with `sandbox create` and `confirm: true` in `read-only` mode | ✓ refused, see below |
| Partner Center seller list without a seller | ✓ the CLI's HTTP 403 is passed on with its correlation id |
| PlayFab `title-data get` without a Partner Center seller | ✓ |
| PlayFab `title-data set` in `write` mode | ✓ written, and logged |

What the agent got back when it tried to create a sandbox in `read-only` mode:

```json
{
  "refused": true,
  "changed": false,
  "message": "Not allowed in 'read-only' mode: 'sandbox create' can't be undone by the CLI or in Partner Center.",
  "kind": "irreversible",
  "mode": "read-only",
  "howToEnable": "The user can allow changes by restarting this server with XBOX_MCP_MODE=write (or full for irreversible commands)."
}
```

The audit log entry for the PlayFab write (one line in the file, shown here formatted):

```json
{
  "time": "2026-12-11T12:42:50.633Z",
  "tool": "xbox_change",
  "kind": "write",
  "argv": ["playfab", "title-data", "set", "--key", "test", "--value", "hello",
           "--playfab-title-id", "30F12", "--confirm"],
  "summary": "first real write test",
  "exitCode": 0,
  "durationMs": 1014
}
```

Not tested yet: anything that needs a Partner Center seller (games, sandboxes, playtests, XBOX services configuration). Reports are welcome.

## Tools

| Tool | What it does |
| --- | --- |
| `xbox_auth_status`, `xbox_auth_login`, `xbox_auth_logout` | Sign-in state; browser sign-in; sign out |
| `xbox_context_get`, `xbox_context_set` | Saved default seller, title, sandbox and PlayFab title |
| `xbox_seller_list`, `xbox_game_list`, `xbox_sandbox_list`, `xbox_playtest_list` | Common lookups |
| `xbox_help` | The installed CLI's Help for any command, which is the authority on its options |
| `xbox_skill`, resource `xbox://skill` | The CLI's built-in agent skill (`xbox --skill`) |
| `xbox_classify` | Dry run: shows what a command would do, whether it can be undone, and which tool may run it |
| `xbox_read` | Runs any read-only command, including `playfab api /…/Get*` |
| `xbox_change` | Runs a change. Requires a `summary` for the audit log, and `confirm: true` for commands the CLI asks about. Listed in every mode; in `read-only` it changes nothing and says how to enable it, and in `write` it refuses irreversible commands. |

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `XBOX_MCP_MODE` | `read-only` | `read-only`, `write` or `full` (or pass `--mode=`) |
| `XBOX_MCP_BIN` | `xbox` | Path to the CLI |
| `XBOX_MCP_TIMEOUT_MS` | `600000` | Per-command timeout |
| `XBOX_MCP_MAX_OUTPUT_BYTES` | `200000` | Longer output is truncated |
| `XBOX_MCP_AUDIT_LOG` | `~/.xbox-mcp/audit.jsonl` | `off` to disable |

The CLI's own settings (`XBOX_SELLER_ID`, `XBOX_PLAYFAB_TITLE_ID`, `XBOX_AUDITLOG__ENABLED`, …) pass straight through.

## Development

```bash
npm test   # builds, then runs the suite against test/fake-xbox.mjs; no Partner Center account needed
```

The XBOX CLI is a technical preview, so its commands can change between releases. The safety rules live in [`src/safety.ts`](src/safety.ts). Commands the server doesn't recognise are treated as changes.

## License

MIT
