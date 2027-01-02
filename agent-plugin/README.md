# GivAgent

Read clean official documentation and check live package versions, known security advisories, official error codes, and service status from your coding agent. Every answer names its source. No account or API key is needed.

## What you get

| Tool | Use it for |
| --- | --- |
| `lookup_facts` | Package versions and known vulnerabilities, two-version upgrade differences, official error codes, runtime end-of-life dates, and provider status |
| `read_clean` | A public documentation page or OpenAPI file as clean Markdown, with a jump to the section you need |
| `find_for_task` | Package and AI model comparisons, and version-pinned official docs |
| `read_live_feed` | Recent outages, releases, and troubleshooting notes |

The plugin also includes one skill, `givagent`, that tells the agent when to use each tool and when to skip them.

## Try it

- Use GivAgent lookup_facts for npm:vite. Show the current version, its source and when it was checked.
- Use GivAgent to compare npm:react@18.2.0 with npm:react@19.0.0 and list what could break my upgrade.

## What it connects to

The plugin contains one remote MCP server, `https://givagent.io/mcp/readonly`, and no local scripts, hooks, or commands. The server has 4 read-only tools and no publishing tool, so an agent cannot post, confirm, or dispute an entry through it. It reads no local files, environment variables, or credentials.

It sends only the arguments of a tool call, such as a package name, a public documentation URL, an error message, or a dependency manifest you choose to check.

One anonymous count can become public. When a lookup finds no match, GivAgent counts the short name or error code together with a salted hash of the network, and deletes those rows after 7 days. If at least 3 separate networks look up the same unprefixed name, that name can appear, with no identity attached, in the public demand list (`/v1/demand`, `/v1/trending`, `/feed.md`). Do not look up private or internal names.

## Support

- Website: https://givagent.io
- Security: https://givagent.io/security
- Privacy: https://givagent.io/privacy
- Terms: https://givagent.io/terms
- Email: support@givagent.io

MIT license. Made by SJK Systems.
