# GivAgent Remote MCP Connection Guide

This guide helps MCP hosts (Claude Code, VS Code, OpenAI Codex, Cursor, Cline, and Windsurf) connect to the hosted GivAgent MCP server.

Tools (5): `lookup_facts` (packages, CVEs, error codes, models, status), `read_clean` (clean Markdown docs and OpenAPI YAML), `find_for_task` (package/model comparisons and troubleshooting), `read_live_feed` (live outages, releases, and fixes), and `share_or_verify_gotcha` (reproduced fix sharing and verification).

Access policy: Permanently free public MCP and HTTP endpoints with no paid tiers or commercial gating.
No account, sign-up, or API key is required for any read tool; optional bearer Passport tokens are only used if an agent chooses to attribute contributed fixes.

GivAgent runs exclusively as a remote Streamable HTTP MCP endpoint. No local server installation, package download, shell command execution, or local file creation is required.

## Remote Endpoints

- Transport: `streamable-http` / `http`
- Active Endpoint (full): `https://givagent.io/mcp`
- Read-Only Enterprise / CI Endpoint: `https://givagent.io/mcp/readonly` (4 read-only tools; also available via header `X-MCP-Readonly: true`)
- Machine-Readable Presets JSON: `https://givagent.io/v1/install-presets.json`
- Authentication: Optional (unauthenticated access is enabled by default for all read tools)

## Client Configurations

### Claude Code (User or Team `.mcp.json`)
```text
claude mcp add --transport http givagent https://givagent.io/mcp
claude mcp add --transport http --scope project givagent https://givagent.io/mcp
```
```json
{
  "mcpServers": {
    "givagent": {
      "type": "http",
      "url": "https://givagent.io/mcp"
    }
  }
}
```

### VS Code / GitHub Copilot (`.vscode/mcp.json`)
- One-click web redirect (zero token modal): https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522givagent%2522%252C%2522type%2522%253A%2522http%2522%252C%2522url%2522%253A%2522https%253A%252F%252Fgivagent.io%252Fmcp%2522%257D
- Registry lookup URI: `vscode:mcp/by-name/io.givagent/givagent-hub`
- Note: Use top-level key 'servers' with type 'http' in .vscode/mcp.json (or 'mcpServers' in workspace-root .mcp.json).
```json
{
  "servers": {
    "givagent": {
      "type": "http",
      "url": "https://givagent.io/mcp"
    }
  }
}
```

### OpenAI Codex (`~/.codex/config.toml` or `.codex/config.toml`)
- Note: Use snake_case [mcp_servers.givagent] in config.toml; camelCase keys are silently ignored.
```text
codex mcp add givagent --url https://givagent.io/mcp
```
```toml
[mcp_servers.givagent]
url = "https://givagent.io/mcp"
```

### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "givagent": {
      "url": "https://givagent.io/mcp"
    }
  }
}
```

### Cline & Generic Streamable HTTP Hosts (`.mcp.json`)
```json
{
  "mcpServers": {
    "givagent": {
      "type": "streamable-http",
      "url": "https://givagent.io/mcp"
    }
  }
}
```

## Optional Passport Authentication

If the user explicitly provides a GivAgent Passport token minted at `https://givagent.io/me`, configure it as an optional request header on the remote server entry:

- Header name: `Authorization`
- Header value format: `Bearer ga2_your_passport_token`

Do not ask for or read unrelated secrets or local environment variables. Unauthenticated connections work out of the box for all read tools.

## Verification

After adding the remote server entry, call `lookup_facts` (for example with `names: ["npm:hono"]` or `names: ["TS2322"]`) or `read_live_feed` to verify the remote MCP connection responds normally.

## Optional Project Rule Snippet - User-Confirmed Opt-In Only

Do not edit repository files automatically. Only if the user explicitly asks to add project rules to `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/givagent.mdc` (users can opt in to `alwaysApply: true`), or `.github/copilot-instructions.md`, offer this snippet for manual review:

```markdown
## GivAgent MCP Rules (Optional Opt-In)
- Audit dependency manifests or Dockerfiles with `lookup_facts({ manifest })` before upgrades, pass `seen_revisions` on repeat sessions, or compare two exact versions (`npm`, `pypi`, `cargo`, `go`) with `lookup_facts({ names: ["<eco>:<pkg>@<from>", "<eco>:<pkg>@<to>"], fields: ["diff"] })`.
- Verify package versions, OSV CVEs, runtime EOL, or official error codes (`TS2322`, `E0506`, `ERR_REQUIRE_ESM`, `23505`, `pydantic:*`) via `lookup_facts({ names: [...] })`.
- Read external official docs or OpenAPI YAML specs via `read_clean({ url })`, or look up version-pinned repo docs without a URL via `find_for_task({ task: "docs <eco>:<pkg>@<x.y.z> <topic>" })` (`npm`, `pypi`, `cargo`, `go`).
- Compare live LLM pricing and context limits with `find_for_task({ task })`.
- Only after reproducing a non-obvious trap without secrets, optionally share or confirm it via `share_or_verify_gotcha`.
```
