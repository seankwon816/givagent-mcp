// Zero-dependency npm package-lock.json v3 direct-dependency review helper for givagent-mcp.
// Privacy-first: local preview is default (0 network calls); --send transmits only approved
// public registry.npmjs.org exact version pairs to GivAgent /mcp/readonly.

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, statSync } from "node:fs";

export const DEFAULT_READONLY_ENDPOINT = "https://givagent.io/mcp/readonly";
export const MAX_LOCKFILE_BYTES = 2 * 1024 * 1024;
export const MAX_REMOTE_PAIRS = 3;

const EXACT_STABLE_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const VALID_NPM_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/;

export function parseStableSemver(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^v/i, "");
  const m = EXACT_STABLE_SEMVER_RE.exec(trimmed);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), raw: `${m[1]}.${m[2]}.${m[3]}` };
}

export function compareStableSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function isPublicNpmResolvedUrl(resolvedUrl) {
  if (typeof resolvedUrl !== "string" || !resolvedUrl.trim()) return false;
  try {
    const u = new URL(resolvedUrl.trim());
    return u.protocol === "https:" && u.hostname.toLowerCase() === "registry.npmjs.org" && u.pathname.endsWith(".tgz");
  } catch {
    return false;
  }
}

function isSafeNpmName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 214 && !name.includes("..") && VALID_NPM_NAME_RE.test(name);
}

function isScopedNpmName(name) {
  return typeof name === "string" && name.startsWith("@");
}

function isSafeDeclarationSpec(spec) {
  if (typeof spec !== "string") return false;
  const s = spec.trim();
  if (!s || s.length > 64) return false;
  if (/^(?:npm:|file:|link:|workspace:|git\+|git:|https?:|github:|bitbucket:|gitlab:)/i.test(s)) return false;
  if (s.includes("/") || s.includes("@")) return false;
  return true;
}

function normalizeAllowSet(allowPackages) {
  return Array.isArray(allowPackages) && allowPackages.length > 0
    ? new Set(allowPackages.map((s) => s.trim().toLowerCase()).filter(Boolean))
    : null;
}

function evaluateAllowlistPolicy(name, allowSet) {
  const lower = name.toLowerCase();
  if (isScopedNpmName(name) && !(allowSet && allowSet.has(lower))) {
    return { allowed: false, reason: "scoped_requires_allowlist" };
  }
  if (allowSet && !allowSet.has(lower)) {
    return { allowed: false, reason: "not_in_allowlist" };
  }
  return { allowed: true, reason: null };
}

export function readBoundedLockfileFromDisk(filePath, maxBytes = MAX_LOCKFILE_BYTES) {
  const st = statSync(filePath);
  if (st.size > maxBytes) {
    throw new Error(`package-lock.json exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB local cap (${st.size} bytes).`);
  }
  return readFileSync(filePath, "utf8");
}

function extractPackageNameFromLockKey(key) {
  const marker = "node_modules/";
  const idx = key.lastIndexOf(marker);
  if (idx === -1) return null;
  return key.slice(idx + marker.length);
}

export function parseNpmLockfileV3(rawText, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_LOCKFILE_BYTES;
  const byteLen = Buffer.byteLength(rawText, "utf8");
  if (byteLen > maxBytes) {
    throw new Error(`package-lock.json exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB local cap (${byteLen} bytes).`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid package-lock.json JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid package-lock.json root object.");
  }
  if (parsed.lockfileVersion !== 3 && parsed.lockfileVersion !== 2) {
    throw new Error(`Unsupported lockfileVersion (${String(parsed.lockfileVersion ?? "missing")}); npm lockfile v3 is required.`);
  }
  const packages = parsed.packages;
  if (!packages || typeof packages !== "object" || Array.isArray(packages)) {
    throw new Error("package-lock.json is missing the v3 packages map.");
  }

  const rootEntry = packages[""] && typeof packages[""] === "object" ? packages[""] : {};
  const directDeclared = new Map();
  for (const section of ["dependencies", "devDependencies"]) {
    const map = rootEntry[section];
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    for (const [name, spec] of Object.entries(map)) {
      if (typeof spec === "string") directDeclared.set(name, spec.trim());
    }
  }

  const directInstalled = new Map();
  const majorsByPackage = new Map();
  const allPublicRegistryByPackage = new Map();
  let packageEntryCount = 0;

  for (const [key, meta] of Object.entries(packages)) {
    if (key === "" || !meta || typeof meta !== "object") continue;
    packageEntryCount += 1;
    const pkgName = extractPackageNameFromLockKey(key);
    if (!pkgName) continue;

    const isAlias = typeof meta.name === "string" && meta.name.trim() !== "" && meta.name.trim() !== pkgName;
    const isLink = meta.link === true;
    const isPublicRegistry = !isAlias && !isLink && isSafeNpmName(pkgName) && isPublicNpmResolvedUrl(meta.resolved);
    const prevPub = allPublicRegistryByPackage.get(pkgName);
    allPublicRegistryByPackage.set(pkgName, prevPub === undefined ? isPublicRegistry : prevPub && isPublicRegistry);

    const sem = parseStableSemver(meta.version);
    if (sem) {
      let set = majorsByPackage.get(pkgName);
      if (!set) {
        set = new Set();
        majorsByPackage.set(pkgName, set);
      }
      set.add(sem.major);
    }

    if (key === `node_modules/${pkgName}` && directDeclared.has(pkgName)) {
      const isScoped = isScopedNpmName(pkgName);
      directInstalled.set(pkgName, {
        name: pkgName,
        declaredSpec: directDeclared.get(pkgName) ?? null,
        version: typeof meta.version === "string" ? meta.version.trim() : null,
        stableSemver: sem,
        isScoped,
        isPublicRegistry,
        isPublic: isPublicRegistry && !isScoped,
        excludedReason: isLink
          ? "workspace_or_link"
          : isAlias
            ? "npm_alias"
            : !isSafeNpmName(pkgName)
              ? "invalid_name"
              : !isPublicNpmResolvedUrl(meta.resolved)
                ? "non_public_registry"
                : isScoped
                  ? "scoped_requires_allowlist"
                  : !sem
                    ? "prerelease_or_non_semver"
                    : null,
      });
    }
  }

  const multiMajorPackages = [];
  for (const [name, majors] of majorsByPackage.entries()) {
    if (majors.size > 1 && directDeclared.has(name)) {
      multiMajorPackages.push({
        name,
        majors: [...majors].sort((a, b) => a - b),
        isScoped: isScopedNpmName(name),
        allPublicRegistry: allPublicRegistryByPackage.get(name) === true,
      });
    }
  }
  multiMajorPackages.sort((a, b) => a.name.localeCompare(b.name));

  return {
    lockfileVersion: parsed.lockfileVersion,
    packageEntryCount,
    directCount: directDeclared.size,
    directDeclared,
    directInstalled,
    multiMajorPackages,
  };
}

export function diffDirectLockfileVersions(baseLock, headLock, options = {}) {
  const allowSet = normalizeAllowSet(options.allowPackages);

  const upgraded = [];
  const downgraded = [];
  const added = [];
  const removed = [];
  const declarationOnly = [];
  const excluded = [];

  const allDirectNames = [
    ...new Set([...baseLock.directDeclared.keys(), ...headLock.directDeclared.keys()]),
  ].sort();

  // Enforce identical privacy eligibility across ALL outputs (network, Markdown, and --json).
  // Scoped npm packages (@org/pkg) can be private even on registry.npmjs.org, so they require --allow.
  const evaluateExportEligibility = (name, inst) => {
    if (!inst) return { allowed: false, reason: "missing_lockfile_entry" };
    if (!inst.isPublicRegistry) return { allowed: false, reason: inst.excludedReason ?? "non_public_registry" };
    const policy = evaluateAllowlistPolicy(name, allowSet);
    if (!policy.allowed) return policy;
    if (!inst.stableSemver) {
      return { allowed: false, reason: "prerelease_or_non_semver" };
    }
    return { allowed: true, reason: null };
  };

  for (const name of allDirectNames) {
    const baseSpec = baseLock.directDeclared.get(name) ?? null;
    const headSpec = headLock.directDeclared.get(name) ?? null;
    const baseInst = baseLock.directInstalled.get(name) ?? null;
    const headInst = headLock.directInstalled.get(name) ?? null;

    if (baseSpec === null && headSpec !== null) {
      const check = evaluateExportEligibility(name, headInst);
      if (check.allowed) {
        added.push({ name, version: headInst.stableSemver.raw, isPublic: true });
      } else {
        excluded.push({ reason: check.reason });
      }
      continue;
    }
    if (baseSpec !== null && headSpec === null) {
      const check = evaluateExportEligibility(name, baseInst);
      if (check.allowed) {
        removed.push({ name, version: baseInst.stableSemver.raw, isPublic: true });
      } else {
        excluded.push({ reason: check.reason });
      }
      continue;
    }

    const baseVer = baseInst?.version ?? null;
    const headVer = headInst?.version ?? null;
    if (baseVer === headVer) {
      if (baseSpec !== headSpec) {
        const baseCheck = evaluateExportEligibility(name, baseInst);
        const headCheck = evaluateExportEligibility(name, headInst);
        if (
          baseCheck.allowed &&
          headCheck.allowed &&
          isSafeDeclarationSpec(baseSpec) &&
          isSafeDeclarationSpec(headSpec)
        ) {
          declarationOnly.push({ name, fromSpec: baseSpec, toSpec: headSpec, installedVersion: headVer });
        } else {
          const reason = !headCheck.allowed
            ? headCheck.reason
            : !baseCheck.allowed
              ? baseCheck.reason
              : "non_public_spec";
          excluded.push({ reason });
        }
      }
      continue;
    }

    const baseCheck = evaluateExportEligibility(name, baseInst);
    const headCheck = evaluateExportEligibility(name, headInst);
    if (!baseCheck.allowed || !headCheck.allowed) {
      excluded.push({ reason: !headCheck.allowed ? headCheck.reason : baseCheck.reason });
      continue;
    }

    const cmp = compareStableSemver(baseInst.stableSemver, headInst.stableSemver);
    if (cmp < 0) {
      upgraded.push({ name, fromVersion: baseInst.stableSemver.raw, toVersion: headInst.stableSemver.raw });
    } else if (cmp > 0) {
      downgraded.push({ name, fromVersion: baseInst.stableSemver.raw, toVersion: headInst.stableSemver.raw });
    }
  }

  const publicMultiMajor = headLock.multiMajorPackages
    .filter((m) => {
      if (!m.allPublicRegistry) return false;
      const directCheck = evaluateExportEligibility(m.name, headLock.directInstalled.get(m.name) ?? null);
      return directCheck.allowed;
    })
    .map(({ name, majors }) => ({ name, majors }));

  return {
    baseEntryCount: baseLock.packageEntryCount,
    headEntryCount: headLock.packageEntryCount,
    baseDirectCount: baseLock.directCount,
    headDirectCount: headLock.directCount,
    upgraded,
    downgraded,
    added,
    removed,
    declarationOnly,
    excludedCount: excluded.length,
    excludedReasons: countByReason(excluded),
    multiMajorCoexistence: publicMultiMajor,
  };
}

function countByReason(entries) {
  const counts = {};
  for (const item of entries) {
    counts[item.reason] = (counts[item.reason] ?? 0) + 1;
  }
  return counts;
}

export function parsePairSpec(rawPair) {
  const parts = String(rawPair ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 2) {
    throw new Error('Expected --pair "npm:<pkg>@<from>,npm:<pkg>@<to>".');
  }
  const parseOne = (item) => {
    if (!item.toLowerCase().startsWith("npm:")) {
      throw new Error(`Only exact public npm targets are supported in --pair: "${item}"`);
    }
    const rest = item.slice(4);
    const at = rest.lastIndexOf("@");
    if (at <= 0 || at >= rest.length - 1) throw new Error(`Missing exact version in --pair item: "${item}"`);
    const name = rest.slice(0, at).trim().toLowerCase();
    const sem = parseStableSemver(rest.slice(at + 1));
    if (!isSafeNpmName(name) || !sem) throw new Error(`Invalid npm package or stable SemVer in --pair: "${item}"`);
    return { name, version: sem.raw, sem };
  };
  const from = parseOne(parts[0]);
  const to = parseOne(parts[1]);
  if (from.name !== to.name) throw new Error(`Pair packages do not match: "${from.name}" vs "${to.name}".`);
  if (compareStableSemver(from.sem, to.sem) >= 0) {
    throw new Error(`Pair must be ascending (from < to): ${from.version} -> ${to.version}.`);
  }
  return { name: from.name, fromVersion: from.version, toVersion: to.version };
}

function readGitFileAtRef(ref, relPath) {
  if (!/^[a-zA-Z0-9._/~^-]{1,120}$/.test(ref) || ref.startsWith("-")) {
    throw new Error(`Invalid git ref: "${ref}"`);
  }
  return execFileSync("git", ["show", `${ref}:${relPath}`], {
    encoding: "utf8",
    maxBuffer: MAX_LOCKFILE_BYTES + 65_536,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function formatRerunCommand(pair) {
  const allowPart = isScopedNpmName(pair.name) ? ` --allow ${pair.name}` : "";
  return `npx givagent-mcp review --pair npm:${pair.name}@${pair.fromVersion},npm:${pair.name}@${pair.toVersion}${allowPart} --send`;
}

export async function queryGivAgentVersionDiff(pair, options = {}) {
  const endpoint = options.endpoint ?? DEFAULT_READONLY_ENDPOINT;
  const fetchFn = options.fetchFn ?? fetch;
  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "lookup_facts",
        arguments: {
          names: [`npm:${pair.name}@${pair.fromVersion}`, `npm:${pair.name}@${pair.toVersion}`],
          fields: ["diff"],
        },
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    return { ok: false, error: `HTTP ${res.status} from ${endpoint}` };
  }
  const raw = await res.text();
  const dataLine = raw.split("\n").find((l) => l.startsWith("data:"));
  const payload = JSON.parse(dataLine ? dataLine.slice(5) : raw);
  const result = payload?.result ?? {};
  const text = result?.content?.[0]?.text ?? "";
  const structured = result?.structuredContent ?? {};
  if (result.isError === true || structured.status !== "ok") {
    return { ok: false, error: structured.reason ?? (text || "Version diff failed"), structured };
  }
  return { ok: true, text, structured };
}

export function renderReviewMarkdown({ diffSummary, selectedPairs, remoteResults, mode }) {
  const lines = ["## GivAgent PR Dependency Review (npm lockfile v3 direct deps)"];
  if (diffSummary) {
    lines.push(
      `Scope: ${diffSummary.baseDirectCount} -> ${diffSummary.headDirectCount} direct deps (${diffSummary.baseEntryCount} -> ${diffSummary.headEntryCount} lockfile entries) | ${diffSummary.upgraded.length} public upgrade(s) | ${diffSummary.excludedCount} non-public/excluded locally (never sent).`,
    );
    if (diffSummary.multiMajorCoexistence.length > 0) {
      const mm = diffSummary.multiMajorCoexistence
        .slice(0, 4)
        .map((m) => `${m.name} (majors ${m.majors.join(", ")})`)
        .join("; ");
      lines.push(`Multi-major coexistence signal: ${mm}`);
    }
  }

  if (selectedPairs.length === 0) {
    lines.push("No public direct npm upgrades detected. 0 network calls made.");
    return lines.join("\n");
  }

  if (mode === "preview") {
    lines.push("");
    lines.push("Local preview only (0 network calls). Public pairs ready to query with `--send`:");
    for (const pair of selectedPairs) {
      lines.push(`- npm:${pair.name}@${pair.fromVersion} -> npm:${pair.name}@${pair.toVersion}`);
    }
    if (diffSummary && diffSummary.upgraded.length > selectedPairs.length) {
      lines.push(`- (+${diffSummary.upgraded.length - selectedPairs.length} additional upgrades omitted by max=${selectedPairs.length} cap)`);
    }
    lines.push("");
    lines.push(`Re-run with live diff: ${formatRerunCommand(selectedPairs[0])}`);
    return lines.join("\n");
  }

  for (const item of remoteResults) {
    lines.push("");
    if (!item.res.ok) {
      lines.push(`### npm:${item.pair.name} ${item.pair.fromVersion} -> ${item.pair.toVersion}`);
      lines.push(`status: lookup failed (${item.res.error})`);
      lines.push(`rerun: \`${formatRerunCommand(item.pair)}\``);
      continue;
    }
    const s = item.res.structured;
    const node = s.engines_node ?? {};
    const peers = Array.isArray(s.peer_changes) ? s.peer_changes : [];
    const osv = s.osv ?? {};
    const peerSummary =
      peers.length === 0
        ? "no declared peer changes"
        : peers
            .slice(0, 3)
            .map((p) => `${p.peer} (${p.kind}: ${p.from_range ?? "none"} -> ${p.to_range ?? "none"})`)
            .join("; ");
    lines.push(`### npm:${item.pair.name} ${item.pair.fromVersion} -> ${item.pair.toVersion}`);
    lines.push(`- engines.node: ${node.status ?? "unknown"} (${node.from ?? "none"} -> ${node.to ?? "none"})`);
    lines.push(`- peers: ${peerSummary}`);
    lines.push(`- osv: ${osv.from_status ?? "UNCHECKED"} -> ${osv.to_status ?? "UNCHECKED"} | metadata_complete: ${String(s.metadata_complete)}`);
    lines.push(`- sources: ${s.sources?.from ?? ""} | ${s.sources?.to ?? ""}`);
    lines.push(`- rerun: \`${formatRerunCommand(item.pair)}\``);
  }
  return lines.join("\n");
}

function printReviewHelp() {
  console.log(`Usage: givagent-mcp review [options]

Local-first PR dependency review for npm package-lock.json v3 (direct deps only).
Default mode is local preview (0 network calls). Pass --send to query GivAgent read-only MCP
for up to 3 public npm version pairs (private, workspace, alias, and non-npmjs deps are never sent).

Options:
  --base <git-ref>         Base git ref/SHA (reads <ref>:package-lock.json)
  --head <git-ref>         Head git ref/SHA (reads <ref>:package-lock.json)
  --base-file <path>       Read base package-lock.json directly from disk
  --head-file <path>       Read head package-lock.json directly from disk
  --pair <from,to>         Review one exact pair: npm:<pkg>@<from>,npm:<pkg>@<to>
  --allow <pkg1,pkg2>      Explicit allowlist (required to include @scoped packages)
  --max <1..3>             Max public pairs to query sequentially (default 3, cap 3)
  --send                   Send approved public version pairs to /mcp/readonly
  --summary-file <path>    Append compact Markdown summary to a file (e.g. GitHub Job Summary)
  --endpoint <url>         Override read-only MCP endpoint (default ${DEFAULT_READONLY_ENDPOINT})
  --json                   Output structured JSON
  --help, -h               Show review help`);
}

export async function runReviewCli(argv, deps = {}) {
  let baseRef = null;
  let headRef = null;
  let baseFile = null;
  let headFile = null;
  let pairArg = null;
  let allowRaw = null;
  let maxPairs = MAX_REMOTE_PAIRS;
  let send = false;
  let jsonOut = false;
  let summaryFile = null;
  let endpoint = DEFAULT_READONLY_ENDPOINT;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { printReviewHelp(); return 0; }
    if (a === "--send") { send = true; continue; }
    if (a === "--json") { jsonOut = true; continue; }
    if (a === "--base") { baseRef = argv[++i] ?? ""; continue; }
    if (a === "--head") { headRef = argv[++i] ?? ""; continue; }
    if (a === "--base-file") { baseFile = argv[++i] ?? ""; continue; }
    if (a === "--head-file") { headFile = argv[++i] ?? ""; continue; }
    if (a === "--pair") { pairArg = argv[++i] ?? ""; continue; }
    if (a === "--allow") { allowRaw = argv[++i] ?? ""; continue; }
    if (a === "--max") { maxPairs = Math.min(MAX_REMOTE_PAIRS, Math.max(1, Number(argv[++i]) || MAX_REMOTE_PAIRS)); continue; }
    if (a === "--summary-file") { summaryFile = argv[++i] ?? ""; continue; }
    if (a === "--endpoint") { endpoint = argv[++i] ?? DEFAULT_READONLY_ENDPOINT; continue; }
    console.error(`Unknown review option: ${a}. Run "givagent-mcp review --help".`);
    return 1;
  }

  let diffSummary = null;
  let candidatePairs = [];
  const allowPackages = allowRaw ? allowRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const allowSet = normalizeAllowSet(allowPackages);

  try {
    if (pairArg) {
      const parsedPair = parsePairSpec(pairArg);
      const policy = evaluateAllowlistPolicy(parsedPair.name, allowSet);
      if (!policy.allowed) {
        throw new Error(
          policy.reason === "scoped_requires_allowlist"
            ? "Scoped package in --pair requires explicit consent via --allow <@scope/pkg>."
            : "Package in --pair is excluded by --allow.",
        );
      }
      candidatePairs = [parsedPair];
    } else if (baseFile && headFile) {
      const baseLock = parseNpmLockfileV3(readBoundedLockfileFromDisk(baseFile));
      const headLock = parseNpmLockfileV3(readBoundedLockfileFromDisk(headFile));
      diffSummary = diffDirectLockfileVersions(baseLock, headLock, { allowPackages });
      candidatePairs = diffSummary.upgraded;
    } else if (baseRef && headRef) {
      const baseLock = parseNpmLockfileV3(readGitFileAtRef(baseRef, "package-lock.json"));
      const headLock = parseNpmLockfileV3(readGitFileAtRef(headRef, "package-lock.json"));
      diffSummary = diffDirectLockfileVersions(baseLock, headLock, { allowPackages });
      candidatePairs = diffSummary.upgraded;
    } else {
      console.error("Provide --base <ref> --head <ref>, --base-file <f1> --head-file <f2>, or --pair npm:<pkg>@<from>,npm:<pkg>@<to>.");
      return 1;
    }
  } catch (err) {
    console.error(`Review failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const selectedPairs = candidatePairs.slice(0, maxPairs);
  const remoteResults = [];
  const runCache = new Map();

  if (send && selectedPairs.length > 0) {
    for (const pair of selectedPairs) {
      const cacheKey = `${pair.name}@${pair.fromVersion}->${pair.toVersion}`;
      let res = runCache.get(cacheKey);
      if (!res) {
        res = await queryGivAgentVersionDiff(pair, { endpoint, fetchFn: deps.fetchFn });
        runCache.set(cacheKey, res);
      }
      remoteResults.push({ pair, res });
    }
  }

  const mode = send ? "live" : "preview";
  const markdown = renderReviewMarkdown({ diffSummary, selectedPairs, remoteResults, mode });

  if (summaryFile) {
    appendFileSync(summaryFile, `${markdown}\n\n`, "utf8");
  }

  if (jsonOut) {
    console.log(JSON.stringify({ mode, diffSummary, selectedPairs, remoteResults }, null, 2));
  } else {
    console.log(markdown);
  }
  return 0;
}
