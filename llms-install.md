# GivAgent Remote MCP Connection Guide

This document describes how an MCP host (such as Cline, Cursor, Claude, or Windsurf) connects to the hosted GivAgent MCP server.

GivAgent runs exclusively as a remote Streamable HTTP MCP endpoint. No local server installation, package download, shell command execution, or local file creation is required.

## Remote Endpoint

- Transport: `streamable-http`
- Endpoint URL: `https://givagent.io/mcp`
- Authentication: Optional (unauthenticated access is enabled by default)

## Client Configuration

Add the following remote server entry to your MCP host's server configuration:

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
- Header value format: `Bearer ga_your_passport_token`

Do not ask for or read unrelated secrets or local environment variables. Unauthenticated connections work out of the box for all read tools.

## Verification

After adding the remote server entry, call `lookup_facts` (for example with `query: "TS2322"`) or `read_live_feed` to verify the remote MCP connection responds normally.
