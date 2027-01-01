#!/usr/bin/env node
import { execFileSync } from "node:child_process";

const VERSION = "5.4.17";
const BASE = "https://givagent.io";
const REPO_URL = "https://github.com/sjksystems/givagent-mcp";

function printHelp() {
  console.log(`givagent-mcp v${VERSION} (remote Streamable HTTP MCP helper)

Usage: npx givagent-mcp [options]
       npx givagent-mcp review --base <ref> --head <ref> [--send]

Options:
  --client <target>  Connect a client: claude, codex, vscode, cursor, gemini, add-mcp, json
  --readonly         Use read-only endpoint (${BASE}/mcp/readonly, 4 tools)
  --dry-run          Print the official client command without running it
  --check            Check live GivAgent API health (${BASE}/v1/health)
  --verify           Run 2 read-only live MCP task checks (error lookup + version diff)
  --version, -v      Print package version
  --help, -h         Show this help`);
}

function printGuide(url, isReadonly) {
  const name = isReadonly ? "givagent-readonly" : "givagent";
  const cfg = JSON.stringify({ mcpServers: { [name]: { type: "streamable-http", url } } }, null, 2);
  const geminiLine = isReadonly
    ? `Gemini CLI (read-only):  gemini mcp add --scope user --transport http ${name} ${url}`
    : `Gemini CLI:              gemini mcp add --scope user --transport http ${name} ${url} (or: gemini extensions install ${REPO_URL})`;
  console.log(`GivAgent Remote MCP (free, zero sign-up, one-paste setup)
Endpoint: ${url}

Universal (24+ clients): npx -y add-mcp ${url} -n ${name}
Claude Code:             claude mcp add --scope user --transport http ${name} ${url}
OpenAI Codex:            codex mcp add ${name} --url ${url}
${geminiLine}

MCP JSON config:
${cfg}

Next step: run "npx givagent-mcp --verify" to confirm live error-code and version-diff lookups.
Best triggers: dependency upgrades, exact error codes, version-pinned docs, and provider outages.`);
}

async function checkHealth() {
  try {
    const res = await fetch(`${BASE}/v1/health`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    console.log(`OK (${res.status}) ${BASE}/v1/health status=${body.status ?? "ok"} version=${body.version ?? "unknown"}`);
  } catch (err) {
    console.error(`Health check failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const args = process.argv.slice(2);
if (args[0] === "review") {
  const { runReviewCli } = await import("./lockfile-review.mjs");
  process.exit(await runReviewCli(args.slice(1)));
}
let readonly = false, dryRun = false, check = false, verify = false, client = null;
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--help" || a === "-h") { printHelp(); process.exit(0); }
  if (a === "--version" || a === "-v") { console.log(VERSION); process.exit(0); }
  if (a === "--readonly") { readonly = true; continue; }
  if (a === "--dry-run") { dryRun = true; continue; }
  if (a === "--check") { check = true; continue; }
  if (a === "--verify") { verify = true; continue; }
  if (a === "--client") { client = args[++i] ?? ""; continue; }
  if (a.startsWith("--client=")) { client = a.slice("--client=".length); continue; }
  console.error(`Unknown option: ${a}. Run with --help for usage.`); process.exit(1);
}
const url = readonly ? `${BASE}/mcp/readonly` : `${BASE}/mcp`;
const serverName = readonly ? "givagent-readonly" : "givagent";
if (verify && client !== null) { console.error("Run --client and --verify separately."); process.exit(1); }
if (check) await checkHealth();
if (verify) { const { runSelfCheckVerify } = await import("./lockfile-review.mjs"); process.exit(await runSelfCheckVerify(BASE, VERSION)); }
if (check) process.exit(0);
if (client === null) { printGuide(url, readonly); process.exit(0); }
if (client === "json") { console.log(JSON.stringify({ mcpServers: { [serverName]: { type: "streamable-http", url } } }, null, 2)); process.exit(0); }
const commands = {
  claude: ["claude", ["mcp", "add", "--scope", "user", "--transport", "http", serverName, url]],
  codex: ["codex", ["mcp", "add", serverName, "--url", url]],
  vscode: ["code", ["--add-mcp", JSON.stringify({ name: serverName, type: "http", url })]],
  cursor: ["npx", ["-y", "add-mcp", url, "-n", serverName, "-a", "cursor"]],
  gemini: ["gemini", ["mcp", "add", "--scope", "user", "--transport", "http", serverName, url]],
  "add-mcp": ["npx", ["-y", "add-mcp", url, "-n", serverName]],
};
const target = commands[client];
if (!target) { console.error(`Unsupported client "${client}". Choose: claude, codex, vscode, cursor, gemini, add-mcp, json.`); process.exit(1); }
const [cmd, cmdArgs] = target;
if (dryRun) { console.log([cmd, ...cmdArgs.map((s) => (s.includes("{") ? `'${s}'` : s))].join(" ")); process.exit(0); }
const labels = { claude: "Claude Code", codex: "Codex", vscode: "VS Code", cursor: "Cursor", gemini: "Gemini CLI", "add-mcp": "your MCP client" };
try { execFileSync(cmd, cmdArgs, { stdio: "inherit" }); } catch (err) {
  console.error(`Failed to run "${cmd}": ${err instanceof Error ? err.message : String(err)}`); process.exit(1);
}
if (process.stdout.isTTY) {
  console.log(`\n${readonly ? "GivAgent (read-only)" : "GivAgent"} configured for ${labels[client] ?? "your MCP client"}. Open a new chat and try:\n  "Check <public-package> with GivAgent: latest version and official source."`);
}
