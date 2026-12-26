// Zero-dependency local parsers for 6 lockfile/manifest formats:
// package-lock.json (npm), pnpm-lock.yaml (npm), uv.lock (pypi), requirements.txt (pypi),
// Cargo.lock (cargo), and go.mod (go). Enforces 2 MiB size cap and strict public-registry
// filtering so private/workspace/path/git packages never leave the local machine.

import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { isVerifiedPublicNpmScope } from "./public-scopes.mjs";

export const MAX_LOCKFILE_BYTES = 2 * 1024 * 1024;
export const SUPPORTED_LOCKFILE_FILES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "uv.lock",
  "requirements.txt",
  "Cargo.lock",
  "go.mod",
];

const EXACT_STABLE_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const EXACT_STABLE_PYPI_RE = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?$/;
const VALID_NPM_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/;
const VALID_PYPI_NAME_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;
const VALID_CARGO_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/i;
const VALID_GO_MOD_RE = /^[a-z0-9.-]+\.[a-z]{2,}(?:\/[a-z0-9._-]+)+$/i;

export function detectLockfileKind(filePath) {
  const base = String(filePath ?? "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  if (base === "package-lock.json" || base.endsWith("lock.json")) return "package-lock.json";
  if (base === "pnpm-lock.yaml" || base.endsWith(".yaml") || base.endsWith(".yml")) return "pnpm-lock.yaml";
  if (base === "uv.lock" || base.endsWith("uv.lock")) return "uv.lock";
  if (base === "requirements.txt" || (base.includes("requirements") && base.endsWith(".txt"))) return "requirements.txt";
  if (base === "cargo.lock" || base.endsWith("cargo.lock")) return "Cargo.lock";
  if (base === "go.mod" || base.endsWith(".mod")) return "go.mod";
  return null;
}

export function parseStableVersion(raw, ecosystem = "npm") {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^v/i, "");
  if (ecosystem === "pypi") {
    if (/[a-zA-Z-+]/.test(trimmed) || !trimmed.includes(".")) return null;
    const m = EXACT_STABLE_PYPI_RE.exec(trimmed);
    if (!m) return null;
    const parts = trimmed.split(".").map((n) => Number(n));
    return { major: parts[0] ?? 0, minor: parts[1] ?? 0, patch: parts[2] ?? 0, parts, raw: trimmed };
  }
  const m = EXACT_STABLE_SEMVER_RE.exec(trimmed);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  return { major, minor, patch, parts: [major, minor, patch], raw: `${major}.${minor}.${patch}` };
}

export function compareStableVersion(a, b) {
  const len = Math.max(a.parts.length, b.parts.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (a.parts[i] ?? 0) - (b.parts[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function normalizePypiName(name) {
  return String(name ?? "").trim().toLowerCase().replace(/[-_.]+/g, "-");
}

function assertByteCap(rawText, label, maxBytes = MAX_LOCKFILE_BYTES) {
  const byteLen = Buffer.byteLength(rawText, "utf8");
  if (byteLen > maxBytes) {
    throw new Error(`${label} exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB local cap (${byteLen} bytes).`);
  }
}

function unquoteScalar(val) {
  const s = val.trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    return s.slice(1, -1);
  }
  return s;
}

function stripPnpmPeerSuffix(rawVer) {
  const s = unquoteScalar(rawVer).trim();
  const paren = s.indexOf("(");
  return paren >= 0 ? s.slice(0, paren).trim() : s;
}

function isNonPublicNpmSpecifier(raw) {
  return /^(?:workspace:|link:|file:|portal:|patch:|git\+|git:|https?:|github:|gitlab:|bitbucket:|npm:)/i.test(raw);
}

function isStrictPublicNpmRegistryUrl(rawUrl) {
  const cleaned = unquoteScalar(String(rawUrl ?? "")).trim();
  if (!cleaned) return false;
  try {
    const u = new URL(cleaned);
    return (
      u.protocol === "https:" &&
      u.hostname.toLowerCase() === "registry.npmjs.org" &&
      u.port === "" &&
      u.username === "" &&
      u.password === "" &&
      (u.pathname === "" || u.pathname === "/")
    );
  } catch {
    return false;
  }
}

function parsePnpmWorkspaceRegistryYaml(text, state) {
  let inRegistries = false;
  let regIndent = -1;

  const applyRegistryEntry = (rawKey, rawVal) => {
    const key = unquoteScalar(rawKey).trim().toLowerCase();
    const val = unquoteScalar(rawVal).trim();
    if (!key || !val) return;
    if (key === "default" || key === "registry") {
      if (!isStrictPublicNpmRegistryUrl(val)) state.defaultRegistryPrivate = true;
      return;
    }
    if (key.startsWith("@")) {
      const scope = key.endsWith(":registry") ? key.slice(0, -":registry".length) : key;
      if (scope && !isStrictPublicNpmRegistryUrl(val)) state.privateScopes.add(scope);
    }
  };

  for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
    const stripped = rawLine.split("#")[0] ?? "";
    const trimmed = stripped.trim();
    if (!trimmed) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      inRegistries = false;
      regIndent = -1;
      const colon = trimmed.indexOf(":");
      if (colon <= 0) continue;
      const key = unquoteScalar(trimmed.slice(0, colon)).trim().toLowerCase();
      const val = trimmed.slice(colon + 1).trim();
      if (key === "registries") {
        if (val.startsWith("{") && val.endsWith("}")) {
          for (const part of val.slice(1, -1).split(",")) {
            const c = part.indexOf(":");
            if (c > 0) applyRegistryEntry(part.slice(0, c), part.slice(c + 1));
          }
        } else {
          inRegistries = true;
        }
        continue;
      }
      if (key === "registry") {
        if (!isStrictPublicNpmRegistryUrl(val)) state.defaultRegistryPrivate = true;
      } else if ((key === "alwaysauth" || key === "always-auth") && unquoteScalar(val).toLowerCase() === "true") {
        state.defaultRegistryPrivate = true;
      } else if (key.startsWith("@") && key.endsWith(":registry")) {
        const scope = key.slice(0, -":registry".length);
        if (scope && !isStrictPublicNpmRegistryUrl(val)) state.privateScopes.add(scope);
      }
      continue;
    }

    if (inRegistries) {
      if (regIndent === -1) regIndent = indent;
      if (indent < regIndent) {
        inRegistries = false;
        regIndent = -1;
        continue;
      }
      const colon = trimmed.indexOf(":");
      if (colon > 0) applyRegistryEntry(trimmed.slice(0, colon), trimmed.slice(colon + 1));
    }
  }
}

function isDefaultHomeNpmrcPath(rawPath, env) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return false;
  const home =
    (env && typeof env.HOME === "string" && env.HOME.trim()) ||
    (env && typeof env.USERPROFILE === "string" && env.USERPROFILE.trim()) ||
    homedir();
  if (!home) return false;
  const expanded =
    trimmed === "~/.npmrc" || trimmed === "~\\.npmrc"
      ? resolve(home, ".npmrc")
      : resolve(trimmed);
  const defaultHomeNpmrc = resolve(home, ".npmrc");
  return process.platform === "win32"
    ? expanded.toLowerCase() === defaultHomeNpmrc.toLowerCase()
    : expanded === defaultHomeNpmrc;
}

function isDefaultNpmGlobalConfigPath(rawPath, env) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return false;
  const candidate = resolve(trimmed);
  const defaults = new Set(["/etc/npmrc", "/usr/local/etc/npmrc", "/opt/homebrew/etc/npmrc"]);
  for (const prefixKey of ["npm_config_global_prefix", "npm_config_prefix"]) {
    const p = env && typeof env[prefixKey] === "string" ? env[prefixKey].trim() : "";
    if (p) defaults.add(resolve(p, "etc", "npmrc"));
  }
  if (typeof process !== "undefined" && typeof process.execPath === "string" && process.execPath) {
    defaults.add(resolve(dirname(process.execPath), "..", "etc", "npmrc"));
  }
  if (process.platform === "win32") {
    const lower = candidate.toLowerCase();
    for (const d of defaults) {
      if (d.toLowerCase() === lower) return true;
    }
    return false;
  }
  return defaults.has(candidate);
}

export function parseNpmrcRegistryPolicy(
  npmrcTexts = [],
  env = typeof process !== "undefined" ? process.env : {},
  pnpmWorkspaceTexts = [],
) {
  const state = {
    defaultRegistryPrivate: false,
    customUserconfigBlocked: false,
    customGlobalconfigBlocked: false,
    privateScopes: new Set(),
  };

  const inspectLine = (rawLine) => {
    const line = String(rawLine ?? "").split(/[;#]/)[0]?.trim() ?? "";
    if (!line) return;
    const eq = line.indexOf("=");
    if (eq <= 0) return;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim();
    if (key === "registry") {
      if (!isStrictPublicNpmRegistryUrl(val)) state.defaultRegistryPrivate = true;
    } else if (key.startsWith("@") && key.endsWith(":registry")) {
      const scope = key.slice(0, -":registry".length);
      if (scope && !isStrictPublicNpmRegistryUrl(val)) state.privateScopes.add(scope);
    } else if (key === "always-auth" && val.toLowerCase() === "true") {
      state.defaultRegistryPrivate = true;
    }
  };

  for (const text of Array.isArray(npmrcTexts) ? npmrcTexts : []) {
    if (typeof text !== "string") continue;
    for (const line of text.replace(/\r\n/g, "\n").split("\n")) inspectLine(line);
  }

  for (const text of Array.isArray(pnpmWorkspaceTexts) ? pnpmWorkspaceTexts : []) {
    if (typeof text !== "string") continue;
    parsePnpmWorkspaceRegistryYaml(text, state);
  }

  if (env && typeof env === "object") {
    for (const [rawKey, rawVal] of Object.entries(env)) {
      if (typeof rawVal !== "string" || !rawVal.trim()) continue;
      const lowerKey = rawKey.toLowerCase();
      if (lowerKey === "npm_config_registry" || lowerKey === "pnpm_config_registry") {
        if (!isStrictPublicNpmRegistryUrl(rawVal)) state.defaultRegistryPrivate = true;
      } else if (
        (lowerKey === "npm_config_always_auth" || lowerKey === "pnpm_config_always_auth") &&
        rawVal.trim().toLowerCase() === "true"
      ) {
        state.defaultRegistryPrivate = true;
      } else if (lowerKey === "npm_config_userconfig" || lowerKey === "pnpm_config_userconfig") {
        // npm always injects npm_config_userconfig=<HOME>/.npmrc under npx/npm run; treat default home
        // path as neutral without reading it, and fail closed on any custom external userconfig path.
        if (!isDefaultHomeNpmrcPath(rawVal, env)) {
          state.defaultRegistryPrivate = true;
          state.customUserconfigBlocked = true;
        }
      } else if (lowerKey === "npm_config_globalconfig" || lowerKey === "pnpm_config_globalconfig") {
        // npm injects npm_config_globalconfig=<global_prefix>/etc/npmrc under npx; fail closed on custom paths.
        if (!isDefaultNpmGlobalConfigPath(rawVal, env)) {
          state.defaultRegistryPrivate = true;
          state.customGlobalconfigBlocked = true;
        }
      } else if (
        (lowerKey.startsWith("npm_config_@") || lowerKey.startsWith("pnpm_config_@")) &&
        (lowerKey.endsWith(":registry") || lowerKey.endsWith("_registry"))
      ) {
        const prefixLen = lowerKey.startsWith("pnpm_config_") ? "pnpm_config_".length : "npm_config_".length;
        const suffixLen = lowerKey.endsWith(":registry") ? ":registry".length : "_registry".length;
        const scope = lowerKey.slice(prefixLen, -suffixLen);
        if (scope && !isStrictPublicNpmRegistryUrl(rawVal)) state.privateScopes.add(scope);
      }
    }
  }

  return state;
}

function versionTrackKey(sem) {
  if (!sem) return "other";
  return sem.major > 0 ? String(sem.major) : `0.${sem.minor}`;
}

function isPublicNpmRegistryTarballUrl(rawUrl) {
  const cleaned = unquoteScalar(String(rawUrl ?? "")).trim();
  if (!cleaned) return false;
  try {
    const u = new URL(cleaned);
    return (
      u.protocol === "https:" &&
      u.hostname.toLowerCase() === "registry.npmjs.org" &&
      u.port === "" &&
      u.username === "" &&
      u.password === ""
    );
  } catch {
    return false;
  }
}

function parsePnpmPackageEntryKey(rawKey) {
  let key = unquoteScalar(rawKey).trim();
  if (key.startsWith("/")) key = key.slice(1);
  const paren = key.indexOf("(");
  if (paren >= 0) key = key.slice(0, paren).trim();
  if (!key) return null;

  if (key.startsWith("@")) {
    const firstSlash = key.indexOf("/");
    if (firstSlash <= 1) return null;
    const atAfterScope = key.indexOf("@", firstSlash + 1);
    if (atAfterScope > firstSlash + 1) {
      return { name: key.slice(0, atAfterScope), version: key.slice(atAfterScope + 1) };
    }
    const secondSlash = key.indexOf("/", firstSlash + 1);
    if (secondSlash > firstSlash + 1) {
      return { name: key.slice(0, secondSlash), version: key.slice(secondSlash + 1) };
    }
    return null;
  }

  const atIdx = key.indexOf("@");
  if (atIdx > 0) {
    return { name: key.slice(0, atIdx), version: key.slice(atIdx + 1) };
  }
  const slashIdx = key.indexOf("/");
  if (slashIdx > 0) {
    return { name: key.slice(0, slashIdx), version: key.slice(slashIdx + 1) };
  }
  return null;
}

function collectNonPublicPnpmResolutions(lines) {
  const nonPublicNames = new Set();
  const nonPublicExact = new Set();
  const publicTarballExact = new Set();
  let inPackages = false;
  let pkgIndent = -1;
  let current = null;

  const markNonPublic = () => {
    if (!current) return;
    nonPublicNames.add(current.name);
    if (current.version) nonPublicExact.add(`${current.name}@${current.version}`);
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      inPackages = trimmed === "packages:" || trimmed === "snapshots:";
      pkgIndent = -1;
      current = null;
      continue;
    }
    if (!inPackages) continue;

    if (pkgIndent === -1 || indent === pkgIndent) {
      if (trimmed.endsWith(":")) {
        pkgIndent = indent;
        const rawKey = trimmed.slice(0, -1).trim();
        current = parsePnpmPackageEntryKey(rawKey);
        if (!current && /^(?:https?:|git\+|file:|link:)/i.test(unquoteScalar(rawKey))) {
          current = null;
        }
      }
      continue;
    }

    if (!current || indent <= pkgIndent) continue;

    const tarballMatch = /\btarball\s*:\s*('[^']*'|"[^"]*"|[^,}\s]+)/i.exec(trimmed);
    if (tarballMatch) {
      if (!isPublicNpmRegistryTarballUrl(tarballMatch[1])) {
        markNonPublic();
      } else if (current.version) {
        publicTarballExact.add(`${current.name}@${current.version}`);
      }
    }
    if (
      /\b(?:directory|repo|commit)\s*:/i.test(trimmed) ||
      /\btype\s*:\s*['"]?(?:git|directory)['"]?(?:[\s,}]|$)/i.test(trimmed)
    ) {
      markNonPublic();
    }
  }

  return { nonPublicNames, nonPublicExact, publicTarballExact };
}

function stripTrailingJsonCommas(rawJson) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < rawJson.length; i += 1) {
    const ch = rawJson[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < rawJson.length && /\s/.test(rawJson[j])) j += 1;
      if (rawJson[j] === "}" || rawJson[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

function collectNonPublicPnpmJsonResolutions(packagesObj) {
  const nonPublicNames = new Set();
  const nonPublicExact = new Set();
  const publicTarballExact = new Set();
  if (!packagesObj || typeof packagesObj !== "object" || Array.isArray(packagesObj)) {
    return { nonPublicNames, nonPublicExact, publicTarballExact };
  }
  for (const [rawKey, meta] of Object.entries(packagesObj)) {
    if (!meta || typeof meta !== "object") continue;
    const current = parsePnpmPackageEntryKey(rawKey);
    if (!current) continue;
    const res = meta.resolution && typeof meta.resolution === "object" ? meta.resolution : meta;
    const tarball = typeof res.tarball === "string" ? res.tarball : typeof meta.tarball === "string" ? meta.tarball : null;
    if (tarball) {
      if (!isPublicNpmRegistryTarballUrl(tarball)) {
        nonPublicNames.add(current.name);
        if (current.version) nonPublicExact.add(`${current.name}@${current.version}`);
      } else if (current.version) {
        publicTarballExact.add(`${current.name}@${current.version}`);
      }
    }
    const resType = String(res.type ?? meta.type ?? "").toLowerCase();
    if (
      res.directory ||
      res.repo ||
      res.commit ||
      meta.directory ||
      meta.repo ||
      meta.commit ||
      resType === "git" ||
      resType === "directory"
    ) {
      nonPublicNames.add(current.name);
      if (current.version) nonPublicExact.add(`${current.name}@${current.version}`);
    }
  }
  return { nonPublicNames, nonPublicExact, publicTarballExact };
}

function isSupportedYamlPnpmVersion(rawVer) {
  const v = unquoteScalar(String(rawVer ?? "")).trim();
  return /^(?:6|9)(?:\.\d+)*$/.test(v);
}

function isSupportedJsonPnpmVersion(rawVer) {
  const v = unquoteScalar(String(rawVer ?? "")).trim();
  return /^13(?:\.\d+)*$/.test(v);
}

// Parses pnpm-lock.yaml (v6, v9 YAML and v13 JSON/flow multi-document format) across root and workspaces.
export function parsePnpmLockfile(rawText, options = {}) {
  assertByteCap(rawText, "pnpm-lock.yaml", options.maxBytes);
  const normalized = rawText.replace(/\r\n/g, "\n");
  const rawDocs = normalized
    .split(/^---\s*$/m)
    .map((d) => d.trim())
    .filter(Boolean);
  if (rawDocs.length === 0) {
    throw new Error("Invalid pnpm-lock.yaml: empty file.");
  }

  const npmrcPolicy =
    options.npmrcPolicy ??
    parseNpmrcRegistryPolicy(options.npmrcTexts ?? [], options.env, options.pnpmWorkspaceTexts ?? []);

  const parsedJsonDocs = [];
  const yamlDocs = [];
  let sawAnyVersionHeader = false;

  for (const docText of rawDocs) {
    if (docText.startsWith("{")) {
      let parsed;
      try {
        parsed = JSON.parse(stripTrailingJsonCommas(docText));
      } catch (err) {
        throw new Error(`Invalid pnpm-lock.yaml flow document: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid pnpm-lock.yaml flow document root.");
      }
      const ver = parsed.lockfileVersion;
      if (ver === undefined || ver === null || String(ver).trim() === "") {
        throw new Error("Invalid pnpm-lock.yaml: missing lockfileVersion header.");
      }
      sawAnyVersionHeader = true;
      if (!isSupportedJsonPnpmVersion(ver)) {
        throw new Error(`Unsupported pnpm-lock.yaml lockfileVersion (${String(ver)}); supported: 6.x, 9.x, 13.x.`);
      }
      parsedJsonDocs.push(parsed);
      continue;
    }

    const docLines = docText.split("\n");
    const verLine = docLines.find((l) => /^lockfileVersion\s*:/.test(l.trim()));
    if (verLine) {
      sawAnyVersionHeader = true;
      const verVal = unquoteScalar(verLine.slice(verLine.indexOf(":") + 1).trim());
      if (!isSupportedYamlPnpmVersion(verVal)) {
        throw new Error(`Unsupported pnpm-lock.yaml lockfileVersion (${verVal}); supported: 6.x, 9.x, 13.x.`);
      }
      yamlDocs.push(docLines);
    }
  }

  if (!sawAnyVersionHeader) {
    throw new Error("Invalid pnpm-lock.yaml: missing lockfileVersion header.");
  }

  const directDeclared = new Map();
  const directInstalled = new Map();
  const directVersions = new Map();
  const majorsByPackage = new Map();
  const allPublicRegistryByPackage = new Map();

  const recordDirectDep = (importerKey, name, spec, verRaw, resolutions) => {
    const strippedVer = stripPnpmPeerSuffix(verRaw);
    const isScoped = name.startsWith("@");
    const scope = isScoped && name.includes("/") ? name.slice(0, name.indexOf("/")).toLowerCase() : null;
    const explicitPublicTarball = strippedVer ? resolutions.publicTarballExact.has(`${name}@${strippedVer}`) : false;
    const hasPrivateNpmrc =
      !explicitPublicTarball &&
      (npmrcPolicy.defaultRegistryPrivate || (scope !== null && npmrcPolicy.privateScopes.has(scope)));
    const hasPrivateTarball =
      resolutions.nonPublicNames.has(name) ||
      (strippedVer ? resolutions.nonPublicExact.has(`${name}@${strippedVer}`) : false);
    const isPrivateConfirmed =
      hasPrivateNpmrc ||
      hasPrivateTarball ||
      isNonPublicNpmSpecifier(spec) ||
      isNonPublicNpmSpecifier(strippedVer) ||
      strippedVer.includes("/") ||
      !VALID_NPM_NAME_RE.test(name);
    const cleanedVer = isPrivateConfirmed ? "" : strippedVer;
    const sem = cleanedVer ? parseStableVersion(cleanedVer, "npm") : null;
    const isProvenPublic = !isPrivateConfirmed && explicitPublicTarball;
    const scopeAllowed = !isScoped || isVerifiedPublicNpmScope(name);

    const prevAllPub = allPublicRegistryByPackage.get(name);
    allPublicRegistryByPackage.set(
      name,
      prevAllPub === undefined ? !isPrivateConfirmed : prevAllPub && !isPrivateConfirmed,
    );
    if (sem) {
      let set = majorsByPackage.get(name);
      if (!set) {
        set = new Set();
        majorsByPackage.set(name, set);
      }
      set.add(sem.major);
    }

    const entry = {
      ecosystem: "npm",
      name,
      owner: importerKey,
      declaredSpec: spec || null,
      version: cleanedVer || verRaw || null,
      stableSemver: sem,
      isScoped,
      isPrivateConfirmed,
      isProvenPublic,
      isPublicRegistry: isProvenPublic,
      isPublic: isProvenPublic && scopeAllowed,
      excludedReason: isPrivateConfirmed
        ? spec.startsWith("workspace:") || verRaw.startsWith("link:")
          ? "workspace_or_link"
          : spec.startsWith("npm:")
            ? "npm_alias"
            : hasPrivateNpmrc && !hasPrivateTarball && npmrcPolicy.customGlobalconfigBlocked && !npmrcPolicy.customUserconfigBlocked
              ? "custom_npm_globalconfig"
              : hasPrivateNpmrc && !hasPrivateTarball && npmrcPolicy.customUserconfigBlocked
                ? "custom_npm_userconfig"
                : "non_public_registry"
        : !scopeAllowed
          ? "scoped_requires_allowlist"
          : !sem
            ? "prerelease_or_non_semver"
            : !isProvenPublic
              ? "unproven_public_registry"
              : null,
    };

    let trackMap = directVersions.get(name);
    if (!trackMap) {
      trackMap = new Map();
      directVersions.set(name, trackMap);
    }
    const tKey = `${importerKey}::${versionTrackKey(sem)}`;
    const prevTrack = trackMap.get(tKey);
    if (
      !prevTrack ||
      entry.isPrivateConfirmed ||
      (!prevTrack.isPrivateConfirmed &&
        entry.stableSemver &&
        (!prevTrack.stableSemver || compareStableVersion(entry.stableSemver, prevTrack.stableSemver) > 0))
    ) {
      trackMap.set(tKey, entry);
    }

    const existing = directInstalled.get(name);
    if (!existing) {
      directDeclared.set(name, spec || verRaw);
      directInstalled.set(name, entry);
      return;
    }
    // If any workspace importer uses a confirmed private resolution for this package, keep it blocked.
    if (entry.isPrivateConfirmed) {
      directDeclared.set(name, spec || verRaw);
      directInstalled.set(name, entry);
      return;
    }
    if (existing.isPrivateConfirmed) return;
    if (entry.stableSemver && (!existing.stableSemver || compareStableVersion(entry.stableSemver, existing.stableSemver) > 0)) {
      directDeclared.set(name, spec || verRaw);
      directInstalled.set(name, entry);
    }
  };

  if (parsedJsonDocs.length > 0) {
    for (const doc of parsedJsonDocs) {
      const resolutions = collectNonPublicPnpmJsonResolutions(doc.packages);
      const projects =
        doc.projects && typeof doc.projects === "object" && !Array.isArray(doc.projects)
          ? doc.projects
          : doc.importers && typeof doc.importers === "object" && !Array.isArray(doc.importers)
            ? doc.importers
            : {};
      for (const [importerKey, proj] of Object.entries(projects)) {
        if (!proj || typeof proj !== "object") continue;
        for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
          const deps = proj[section];
          if (!deps || typeof deps !== "object" || Array.isArray(deps)) continue;
          for (const [pkgName, val] of Object.entries(deps)) {
            if (typeof val === "string") {
              recordDirectDep(importerKey, pkgName, val, val, resolutions);
            } else if (val && typeof val === "object") {
              const spec = typeof val.specifier === "string" ? val.specifier : "";
              const ver = typeof val.version === "string" ? val.version : "";
              recordDirectDep(importerKey, pkgName, spec, ver, resolutions);
            }
          }
        }
      }
    }
  } else {
    for (const lines of yamlDocs) {
      const resolutions = collectNonPublicPnpmResolutions(lines);
      let inImporters = false;
      let inImporter = false;
      let currentImporter = ".";
      let importerIndent = -1;
      let sectionIndent = -1;
      let depIndent = -1;
      let currentPkg = null;
      let currentSpec = null;
      let currentVer = null;

      const flushPkg = () => {
        if (!currentPkg) return;
        const name = currentPkg;
        const spec = currentSpec ?? "";
        const verRaw = currentVer ?? "";
        currentPkg = null;
        currentSpec = null;
        currentVer = null;
        recordDirectDep(currentImporter, name, spec, verRaw, resolutions);
      };

      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const indent = rawLine.length - rawLine.trimStart().length;

        if (indent === 0) {
          flushPkg();
          inImporters = trimmed === "importers:";
          inImporter = false;
          currentImporter = ".";
          importerIndent = -1;
          sectionIndent = -1;
          depIndent = -1;
          if (
            trimmed === "dependencies:" ||
            trimmed === "devDependencies:" ||
            trimmed === "optionalDependencies:"
          ) {
            inImporter = true;
            sectionIndent = 0;
            depIndent = -1;
          }
          continue;
        }

        if (inImporters) {
          if (importerIndent === -1 || indent <= importerIndent) {
            flushPkg();
            if (trimmed.endsWith(":")) {
              inImporter = true;
              currentImporter = unquoteScalar(trimmed.slice(0, -1).trim()) || ".";
              importerIndent = indent;
              sectionIndent = -1;
              depIndent = -1;
            } else {
              inImporter = false;
            }
            continue;
          }
        }

        if (!inImporter) continue;

        if (sectionIndent === -1 || indent <= sectionIndent) {
          if (
            trimmed === "dependencies:" ||
            trimmed === "devDependencies:" ||
            trimmed === "optionalDependencies:"
          ) {
            flushPkg();
            sectionIndent = indent;
            depIndent = -1;
            continue;
          }
          if (sectionIndent !== -1 && indent <= sectionIndent) {
            flushPkg();
            sectionIndent = -1;
            depIndent = -1;
            continue;
          }
        }

        if (sectionIndent === -1) continue;

        if (depIndent === -1 || indent === depIndent) {
          flushPkg();
          const colonIdx = trimmed.indexOf(":");
          if (colonIdx <= 0) continue;
          const pkgKey = unquoteScalar(trimmed.slice(0, colonIdx));
          const inlineVal = trimmed.slice(colonIdx + 1).trim();
          depIndent = indent;
          currentPkg = pkgKey;
          if (inlineVal) {
            currentSpec = unquoteScalar(inlineVal);
            currentVer = unquoteScalar(inlineVal);
            flushPkg();
          }
          continue;
        }

        if (currentPkg && indent > depIndent) {
          const colonIdx = trimmed.indexOf(":");
          if (colonIdx > 0) {
            const k = trimmed.slice(0, colonIdx).trim();
            const v = unquoteScalar(trimmed.slice(colonIdx + 1).trim());
            if (k === "specifier") currentSpec = v;
            else if (k === "version") currentVer = v;
          }
        }
      }
      flushPkg();
    }
  }

  const multiMajorPackages = [];
  for (const [name, majors] of majorsByPackage.entries()) {
    if (majors.size > 1 && directDeclared.has(name)) {
      multiMajorPackages.push({
        name,
        majors: [...majors].sort((a, b) => a - b),
        isScoped: name.startsWith("@"),
        allPublicRegistry: allPublicRegistryByPackage.get(name) === true,
      });
    }
  }
  multiMajorPackages.sort((a, b) => a.name.localeCompare(b.name));

  return {
    ecosystem: "npm",
    lockfileKind: "pnpm-lock.yaml",
    packageEntryCount: directInstalled.size,
    directCount: directDeclared.size,
    directDeclared,
    directInstalled,
    directVersions,
    multiMajorPackages,
  };
}

// Bracket-depth-aware TOML array extractor so nested arrays like extra = ["dev"]
// do not prematurely terminate dependencies = [ ... ].
function extractTomlArrayBody(block, fieldName) {
  const startRe = new RegExp(`^\\s*${fieldName}\\s*=\\s*\\[`, "m");
  const m = startRe.exec(block);
  if (!m) return null;
  let i = m.index + m[0].length;
  let depth = 1;
  let quote = null;
  let escaped = false;
  const start = i;
  for (; i < block.length; i += 1) {
    const ch = block[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\" && quote === '"') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return block.slice(start, i);
    }
  }
  return null;
}

// Parses Python uv.lock (TOML [[package]] blocks). Restricts to public pypi.org/simple registry.
export function parseUvLockfile(rawText, options = {}) {
  assertByteCap(rawText, "uv.lock", options.maxBytes);
  const blocks = rawText.replace(/\r\n/g, "\n").split(/^\[\[package\]\]\s*$/m).slice(1);
  if (blocks.length === 0) {
    throw new Error("Invalid uv.lock: no [[package]] entries found.");
  }

  const allPkgs = new Map();
  const rootDirectNames = new Set();

  for (const block of blocks) {
    const nameMatch = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(block);
    const verMatch = /^\s*version\s*=\s*["']([^"']+)["']/m.exec(block);
    const srcMatch = /^\s*source\s*=\s*\{([^}]+)\}/m.exec(block);
    if (!nameMatch) continue;
    const rawName = nameMatch[1].trim();
    const normName = normalizePypiName(rawName);
    const ver = verMatch ? verMatch[1].trim() : null;
    const srcInner = srcMatch ? srcMatch[1] : "";

    const isRootVirtual = /\b(?:virtual|editable)\s*=/.test(srcInner);
    if (isRootVirtual) {
      const depBody = extractTomlArrayBody(block, "dependencies");
      if (depBody) {
        const re = /\bname\s*=\s*["']([^"']+)["']/g;
        let m;
        while ((m = re.exec(depBody)) !== null) {
          rootDirectNames.add(normalizePypiName(m[1]));
        }
      }
      continue;
    }

    const regMatch = /registry\s*=\s*["']([^"']+)["']/.exec(srcInner);
    const regUrl = regMatch ? regMatch[1].trim() : "";
    const isPublicPypi = VALID_PYPI_NAME_RE.test(normName) && isStrictPublicPypiSimpleUrl(regUrl);
    const sem = ver ? parseStableVersion(ver, "pypi") : null;

    allPkgs.set(normName, {
      ecosystem: "pypi",
      name: normName,
      declaredSpec: ver ? `==${ver}` : null,
      version: ver,
      stableSemver: sem,
      isScoped: false,
      isPrivateConfirmed: !isPublicPypi,
      isProvenPublic: isPublicPypi,
      isPublicRegistry: isPublicPypi,
      isPublic: isPublicPypi,
      excludedReason: !isPublicPypi ? "non_public_registry" : !sem ? "prerelease_or_non_semver" : null,
    });
  }

  const directDeclared = new Map();
  const directInstalled = new Map();
  const targetNames = rootDirectNames.size > 0 ? [...rootDirectNames] : [...allPkgs.keys()];
  for (const name of targetNames) {
    const entry = allPkgs.get(name);
    if (!entry) continue;
    directDeclared.set(name, entry.declaredSpec ?? "");
    directInstalled.set(name, entry);
  }

  return {
    ecosystem: "pypi",
    lockfileKind: "uv.lock",
    packageEntryCount: allPkgs.size,
    directCount: directDeclared.size,
    directDeclared,
    directInstalled,
    multiMajorPackages: [],
  };
}

function isStrictPublicPypiSimpleUrl(rawUrl) {
  const cleaned = unquoteScalar(String(rawUrl ?? "")).trim();
  if (!cleaned) return false;
  try {
    const u = new URL(cleaned);
    return (
      u.protocol === "https:" &&
      u.hostname.toLowerCase() === "pypi.org" &&
      u.port === "" &&
      u.username === "" &&
      u.password === "" &&
      /^\/simple\/?$/i.test(u.pathname) &&
      u.search === "" &&
      u.hash === ""
    );
  } catch {
    return false;
  }
}

function tokenizeShellWords(line) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

const SAFE_PIP_REQUIREMENT_FLAGS_NO_ARG = new Set([
  "--require-hashes",
  "--prefer-binary",
  "--pre",
  "--no-deps",
  "--use-pep517",
  "--no-build-isolation",
]);

const SAFE_PIP_REQUIREMENT_FLAGS_WITH_ARG = new Set([
  "--hash",
  "--only-binary",
  "--no-binary",
]);

function stripTomlLineComment(rawLine) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\" && quote === '"') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return rawLine.slice(0, i);
  }
  return rawLine;
}

function extractTomlQuotedStrings(rawVal) {
  const out = [];
  let quote = null;
  let escaped = false;
  let cur = "";
  for (let i = 0; i < rawVal.length; i += 1) {
    const ch = rawVal[i];
    if (quote) {
      if (escaped) {
        cur += ch;
        escaped = false;
      } else if (ch === "\\" && quote === '"') {
        escaped = true;
      } else if (ch === quote) {
        out.push(cur);
        cur = "";
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur = "";
    }
  }
  return out;
}

function countTomlDelimDelta(rawLine) {
  let delta = 0;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\" && quote === '"') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "{") delta += 1;
    else if (ch === "]" || ch === "}") delta -= 1;
  }
  return delta;
}

function splitTopLevelTomlComma(inner) {
  const parts = [];
  let cur = "";
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === "\\" && quote === '"') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
      cur += ch;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
      cur += ch;
    } else if (ch === "," && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function hasNonPublicUvInlineIndexValue(rawVal) {
  const trimmed = rawVal.trim();
  const items =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? splitTopLevelTomlComma(trimmed.slice(1, -1))
      : [trimmed];
  for (const item of items) {
    const t = item.trim();
    if (t.startsWith("{") && t.endsWith("}")) {
      for (const pair of splitTopLevelTomlComma(t.slice(1, -1))) {
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        const k = pair.slice(0, eq).trim().toLowerCase().replace(/_/g, "-").replace(/["'\s]/g, "");
        const v = pair.slice(eq + 1).trim();
        if (k === "url") {
          const urls = extractTomlQuotedStrings(v);
          if (urls.some((u) => !isStrictPublicPypiSimpleUrl(u))) return true;
        }
      }
    } else {
      const urls = extractTomlQuotedStrings(t);
      if (urls.some((u) => !isStrictPublicPypiSimpleUrl(u))) return true;
    }
  }
  return false;
}

function hasNonPublicUvConfigTexts(uvConfigTexts = []) {
  for (const item of Array.isArray(uvConfigTexts) ? uvConfigTexts : []) {
    const isPyproject = typeof item === "object" && item !== null && item.kind === "pyproject.toml";
    const text = typeof item === "string" ? item : typeof item?.text === "string" ? item.text : "";
    if (!text) continue;

    let section = "";
    let pendingKey = null;
    let pendingVal = "";
    let delimDepth = 0;

    const inspectUvOptionPath = (uvPath, rawVal) => {
      const val = rawVal.trim();
      if (val.startsWith("{") && val.endsWith("}") && (uvPath === "" || uvPath === "pip")) {
        for (const pair of splitTopLevelTomlComma(val.slice(1, -1))) {
          const eq = pair.indexOf("=");
          if (eq <= 0) continue;
          const subKey = pair.slice(0, eq).trim().toLowerCase().replace(/_/g, "-").replace(/["'\s]/g, "");
          const subVal = pair.slice(eq + 1).trim();
          const subPath = uvPath ? `${uvPath}.${subKey}` : subKey;
          if (inspectUvOptionPath(subPath, subVal)) return true;
        }
        return false;
      }

      if (uvPath === "index" || uvPath === "pip.index") {
        return hasNonPublicUvInlineIndexValue(val);
      }

      const norm = uvPath.startsWith("pip.") ? uvPath.slice("pip.".length) : uvPath;
      if (norm === "no-index" && val.toLowerCase() === "true") return true;
      if (norm === "find-links" && extractTomlQuotedStrings(val).length > 0) return true;
      if (
        norm === "index-url" ||
        norm === "default-index" ||
        norm === "extra-index-url" ||
        norm === "index.url"
      ) {
        const urls = extractTomlQuotedStrings(val);
        if (urls.some((u) => !isStrictPublicPypiSimpleUrl(u))) return true;
      }
      return false;
    };

    const inspectUvKeyVal = (rawKey, rawVal, curSection) => {
      const key = rawKey.trim().toLowerCase().replace(/_/g, "-").replace(/["'\s]/g, "");
      const fullPath = curSection ? `${curSection}.${key}` : key;
      if (isPyproject) {
        if (fullPath === "tool.uv") return inspectUvOptionPath("", rawVal);
        if (!fullPath.startsWith("tool.uv.")) return false;
        return inspectUvOptionPath(fullPath.slice("tool.uv.".length), rawVal);
      }
      const uvPath = fullPath.startsWith("uv.") ? fullPath.slice("uv.".length) : fullPath;
      return inspectUvOptionPath(uvPath, rawVal);
    };

    for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
      const code = stripTomlLineComment(rawLine).trim();
      if (!code) continue;

      if (pendingKey !== null) {
        pendingVal += ` ${code}`;
        delimDepth += countTomlDelimDelta(code);
        if (delimDepth <= 0) {
          if (inspectUvKeyVal(pendingKey, pendingVal, section)) return true;
          pendingKey = null;
          pendingVal = "";
          delimDepth = 0;
        }
        continue;
      }

      if (code.startsWith("[[") && code.endsWith("]]")) {
        section = code.slice(2, -2).trim().toLowerCase().replace(/["'\s]/g, "");
        continue;
      }
      if (code.startsWith("[") && code.endsWith("]")) {
        section = code.slice(1, -1).trim().toLowerCase().replace(/["'\s]/g, "");
        continue;
      }

      const eqIdx = code.indexOf("=");
      if (eqIdx <= 0) continue;
      const k = code.slice(0, eqIdx).trim();
      const v = code.slice(eqIdx + 1).trim();
      const delta = countTomlDelimDelta(v);
      if (delta > 0) {
        pendingKey = k;
        pendingVal = v;
        delimDepth = delta;
      } else if (inspectUvKeyVal(k, v, section)) {
        return true;
      }
    }
    if (pendingKey !== null && inspectUvKeyVal(pendingKey, pendingVal, section)) return true;
  }
  return false;
}

export function hasNonPublicPipConfigOrEnv(
  pipConfigTexts = [],
  env = typeof process !== "undefined" ? process.env : {},
  uvConfigTexts = [],
) {
  if (env && typeof env === "object") {
    for (const noIdxKey of ["PIP_NO_INDEX", "UV_NO_INDEX"]) {
      const noIdx = String(env[noIdxKey] ?? "").trim().toLowerCase();
      if (noIdx && noIdx !== "0" && noIdx !== "false" && noIdx !== "no") return true;
    }
    if (String(env.PIP_FIND_LINKS ?? "").trim()) return true;
    if (String(env.UV_FIND_LINKS ?? "").trim()) return true;
    if (String(env.PIP_TRUSTED_HOST ?? "").trim()) return true;
    // Fail closed on custom external pip/uv config path without opening potentially secret-bearing files.
    if (String(env.PIP_CONFIG_FILE ?? "").trim()) return true;
    if (String(env.UV_CONFIG_FILE ?? "").trim()) return true;
    for (const key of [
      "PIP_INDEX_URL",
      "PIP_EXTRA_INDEX_URL",
      "PIP_PYPI_URL",
      "UV_INDEX_URL",
      "UV_DEFAULT_INDEX",
      "UV_EXTRA_INDEX_URL",
      "UV_INDEX",
    ]) {
      const val = String(env[key] ?? "").trim();
      if (!val) continue;
      for (const rawEntry of val.split(/[\s,]+/).filter(Boolean)) {
        const eqIdx = rawEntry.indexOf("=");
        const candidateUrl =
          key === "UV_INDEX" && eqIdx > 0 && !rawEntry.slice(0, eqIdx).includes("://")
            ? rawEntry.slice(eqIdx + 1)
            : rawEntry;
        if (!isStrictPublicPypiSimpleUrl(candidateUrl)) return true;
      }
    }
  }
  for (const text of Array.isArray(pipConfigTexts) ? pipConfigTexts : []) {
    if (typeof text !== "string") continue;
    let curKey = null;
    let curKeyIndent = -1;
    let curValParts = [];

    const flushPipOption = () => {
      if (!curKey) return false;
      const k = curKey;
      const v = curValParts.join(" ").trim();
      curKey = null;
      curKeyIndent = -1;
      curValParts = [];
      if (k === "no-index" && v && v.toLowerCase() !== "false" && v !== "0") return true;
      if (k === "find-links" || k === "trusted-host") return true;
      if (k === "index-url" || k === "extra-index-url" || k === "pypi-url") {
        const urls = v.split(/\s+/).filter(Boolean);
        if (urls.length === 0 || urls.some((u) => !isStrictPublicPypiSimpleUrl(u))) return true;
      }
      return false;
    };

    for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
      const withoutComment = rawLine.split(/[;#]/)[0] ?? "";
      const trimmed = withoutComment.trim();
      if (!trimmed) continue;
      const indent = rawLine.length - rawLine.trimStart().length;
      if (trimmed.startsWith("[")) {
        if (flushPipOption()) return true;
        continue;
      }
      // Python configparser multiline continuation: only lines indented MORE deeply than the
      // preceding option line append to its value (equally indented lines start a new option).
      if (curKey && indent > curKeyIndent) {
        curValParts.push(trimmed);
        continue;
      }
      if (flushPipOption()) return true;
      // Python configparser supports both '=' and ':' delimiters as well as '_' and '-' option names.
      const sepIdx = trimmed.search(/[=:]/);
      if (sepIdx <= 0) continue;
      curKey = trimmed.slice(0, sepIdx).trim().toLowerCase().replace(/_/g, "-");
      curKeyIndent = indent;
      const firstVal = trimmed.slice(sepIdx + 1).trim();
      curValParts = firstVal ? [firstVal] : [];
    }
    if (flushPipOption()) return true;
  }
  if (hasNonPublicUvConfigTexts(uvConfigTexts)) return true;
  return false;
}

function hasNonPublicPipIndexOptions(lines) {
  for (const rawLine of lines) {
    const code = rawLine.split("#")[0]?.trim() ?? "";
    if (!code) continue;
    const tokens = tokenizeShellWords(code);
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok.startsWith("-")) continue;
      const lower = tok.toLowerCase();
      const eqIdx = lower.indexOf("=");
      const flagName = eqIdx > 0 ? lower.slice(0, eqIdx) : lower;
      const inlineVal = eqIdx > 0 ? tok.slice(eqIdx + 1) : null;

      // Exact public index URL validation for -i / --index-url / --extra-index-url (including pip prefix abbreviations)
      if (
        flagName === "-i" ||
        flagName === "--index-url" ||
        flagName === "--extra-index-url"
      ) {
        const val = inlineVal !== null ? inlineVal : (tokens[++i] ?? "");
        if (!isStrictPublicPypiSimpleUrl(val)) return true;
        continue;
      }
      if (lower.startsWith("-i") && tok.length > 2 && !lower.startsWith("-i-")) {
        const rawVal = tok.startsWith("-i=") || tok.startsWith("-I=") ? tok.slice(3) : tok.slice(2);
        if (!isStrictPublicPypiSimpleUrl(rawVal)) return true;
        continue;
      }
      if (SAFE_PIP_REQUIREMENT_FLAGS_NO_ARG.has(flagName)) continue;
      if (SAFE_PIP_REQUIREMENT_FLAGS_WITH_ARG.has(flagName)) {
        if (inlineVal === null) i += 1;
        continue;
      }
      // Fail closed on -r, -c, --no-index, --pypi-url, --find-links, --trusted-host,
      // abbreviated flags like --extra-index, or any unknown pip option.
      return true;
    }
  }
  return false;
}

// Parses pinned requirements.txt (exact pkg==x.y.z entries only; skips custom indexes/VCS/local paths).
export function parseRequirementsTxt(rawText, options = {}) {
  assertByteCap(rawText, "requirements.txt", options.maxBytes);
  const joined = rawText.replace(/\r\n/g, "\n").replace(/\\\n/g, " ");
  const lines = joined.split("\n");
  const hasCustomIndex =
    hasNonPublicPipIndexOptions(lines) ||
    hasNonPublicPipConfigOrEnv(options.pipConfigTexts ?? [], options.env, options.uvConfigTexts ?? []);

  const directDeclared = new Map();
  const directInstalled = new Map();

  for (const rawLine of lines) {
    const withoutComment = rawLine.split("#")[0]?.trim() ?? "";
    if (!withoutComment || withoutComment.startsWith("-")) continue;
    const withoutMarker = withoutComment.split(";")[0]?.trim() ?? "";
    if (!withoutMarker) continue;

    if (/^(?:git\+|https?:|file:|\.|\/)/i.test(withoutMarker) || withoutMarker.includes(" @ ")) {
      const fakeKey = `non_public_${directDeclared.size}`;
      directDeclared.set(fakeKey, "non_public");
      directInstalled.set(fakeKey, {
        ecosystem: "pypi",
        name: fakeKey,
        declaredSpec: null,
        version: null,
        stableSemver: null,
        isScoped: false,
        isPrivateConfirmed: true,
        isProvenPublic: false,
        isPublicRegistry: false,
        isPublic: false,
        excludedReason: "non_public_registry",
      });
      continue;
    }

    const eqIdx = withoutMarker.indexOf("==");
    if (eqIdx <= 0) continue;
    const rawName = withoutMarker.slice(0, eqIdx).replace(/\[[^\]]*\]/, "").trim();
    const rawVer = withoutMarker.slice(eqIdx + 2).trim().split(/\s+/)[0] ?? "";
    const normName = normalizePypiName(rawName);
    if (!VALID_PYPI_NAME_RE.test(normName)) continue;

    const sem = parseStableVersion(rawVer, "pypi");
    directDeclared.set(normName, `==${rawVer}`);
    directInstalled.set(normName, {
      ecosystem: "pypi",
      name: normName,
      declaredSpec: `==${rawVer}`,
      version: rawVer,
      stableSemver: sem,
      isScoped: false,
      isPrivateConfirmed: hasCustomIndex,
      isProvenPublic: false,
      isPublicRegistry: false,
      isPublic: false,
      excludedReason: hasCustomIndex
        ? "custom_index_url"
        : !sem
          ? "prerelease_or_non_semver"
          : "unproven_public_registry",
    });
  }

  return {
    ecosystem: "pypi",
    lockfileKind: "requirements.txt",
    packageEntryCount: directInstalled.size,
    directCount: directDeclared.size,
    directDeclared,
    directInstalled,
    multiMajorPackages: [],
  };
}

// Parses Rust Cargo.lock (TOML [[package]] blocks). Only crates.io index entries are public.
export function parseCargoLockfile(rawText, options = {}) {
  assertByteCap(rawText, "Cargo.lock", options.maxBytes);
  const blocks = rawText.replace(/\r\n/g, "\n").split(/^\[\[package\]\]\s*$/m).slice(1);
  if (blocks.length === 0) {
    throw new Error("Invalid Cargo.lock: no [[package]] entries found.");
  }

  const allCratesByName = new Map();
  const rootDeps = [];
  let totalPackages = 0;

  for (const block of blocks) {
    const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(block);
    const verMatch = /^\s*version\s*=\s*"([^"]+)"/m.exec(block);
    const srcMatch = /^\s*source\s*=\s*"([^"]+)"/m.exec(block);
    if (!nameMatch || !verMatch) continue;

    const name = nameMatch[1].trim().toLowerCase();
    const ver = verMatch[1].trim();
    const src = srcMatch ? srcMatch[1].trim() : "";

    // Workspace/root package has no source field; extract its direct dependencies (including optional pinned version)
    if (!src) {
      const depsBody = extractTomlArrayBody(block, "dependencies");
      if (depsBody) {
        const re = /"([a-zA-Z0-9_-]+)(?:\s+([^\s"]+))?(?:\s+[^"]*)?"/g;
        let m;
        while ((m = re.exec(depsBody)) !== null) {
          rootDeps.push({ owner: name, name: m[1].toLowerCase(), version: m[2] ? m[2].trim() : null });
        }
      }
      continue;
    }

    totalPackages += 1;
    const isCratesIo =
      VALID_CARGO_NAME_RE.test(name) &&
      (src === "registry+https://github.com/rust-lang/crates.io-index" ||
        src === "sparse+https://index.crates.io/");
    const sem = parseStableVersion(ver, "cargo");
    const entry = {
      ecosystem: "cargo",
      name,
      declaredSpec: ver,
      version: ver,
      stableSemver: sem,
      isScoped: false,
      isPrivateConfirmed: !isCratesIo,
      isProvenPublic: isCratesIo,
      isPublicRegistry: isCratesIo,
      isPublic: isCratesIo,
      excludedReason: !isCratesIo ? "non_public_registry" : !sem ? "prerelease_or_non_semver" : null,
    };
    const list = allCratesByName.get(name) ?? [];
    list.push(entry);
    allCratesByName.set(name, list);
  }

  const pickBestEntry = (candidates, pinnedVersion) => {
    if (!candidates || candidates.length === 0) return null;
    if (pinnedVersion) {
      const exact = candidates.find((c) => c.version === pinnedVersion);
      if (exact) return exact;
    }
    let best = candidates[0];
    for (let i = 1; i < candidates.length; i += 1) {
      const cur = candidates[i];
      if (!cur.isPublicRegistry && best.isPublicRegistry) continue;
      if (cur.stableSemver && (!best.stableSemver || compareStableVersion(cur.stableSemver, best.stableSemver) > 0)) {
        best = cur;
      }
    }
    return best;
  };

  const directDeclared = new Map();
  const directInstalled = new Map();
  const directVersions = new Map();
  const targets =
    rootDeps.length > 0
      ? rootDeps
      : [...allCratesByName.entries()].flatMap(([name, list]) => list.map((e) => ({ owner: "root", name, version: e.version })));

  for (const dep of targets) {
    const candidates = allCratesByName.get(dep.name);
    const entry = pickBestEntry(candidates, dep.version);
    if (!entry) continue;

    let trackMap = directVersions.get(dep.name);
    if (!trackMap) {
      trackMap = new Map();
      directVersions.set(dep.name, trackMap);
    }
    const owner = dep.owner ?? "root";
    const tKey = `${owner}::${versionTrackKey(entry.stableSemver)}`;
    const trackedEntry = { ...entry, owner };
    const prevTrack = trackMap.get(tKey);
    if (
      !prevTrack ||
      trackedEntry.isPrivateConfirmed ||
      (!prevTrack.isPrivateConfirmed &&
        trackedEntry.stableSemver &&
        (!prevTrack.stableSemver || compareStableVersion(trackedEntry.stableSemver, prevTrack.stableSemver) > 0))
    ) {
      trackMap.set(tKey, trackedEntry);
    }

    const existing = directInstalled.get(dep.name);
    if (!existing) {
      directDeclared.set(dep.name, entry.version ?? "");
      directInstalled.set(dep.name, entry);
    } else if (
      entry.isPublicRegistry &&
      entry.stableSemver &&
      (!existing.stableSemver || compareStableVersion(entry.stableSemver, existing.stableSemver) > 0)
    ) {
      directDeclared.set(dep.name, entry.version ?? "");
      directInstalled.set(dep.name, entry);
    } else if (!entry.isPublicRegistry) {
      directDeclared.set(dep.name, entry.version ?? "");
      directInstalled.set(dep.name, entry);
    }
  }

  const multiMajorPackages = [];
  for (const [name, list] of allCratesByName.entries()) {
    if (!directDeclared.has(name) || list.length < 2) continue;
    const majors = new Set();
    let allPub = true;
    for (const item of list) {
      if (!item.isPublicRegistry) allPub = false;
      if (item.stableSemver) majors.add(item.stableSemver.major);
    }
    if (majors.size > 1) {
      multiMajorPackages.push({
        name,
        majors: [...majors].sort((a, b) => a - b),
        isScoped: false,
        allPublicRegistry: allPub,
      });
    }
  }
  multiMajorPackages.sort((a, b) => a.name.localeCompare(b.name));

  return {
    ecosystem: "cargo",
    lockfileKind: "Cargo.lock",
    packageEntryCount: totalPackages,
    directCount: directDeclared.size,
    directDeclared,
    directInstalled,
    directVersions,
    multiMajorPackages,
  };
}

function matchGoGlobSegment(pattern, value) {
  let p = 0;
  let v = 0;
  let star = -1;
  let match = 0;
  while (v < value.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === value[v])) {
      p += 1;
      v += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p;
      match = v;
      p += 1;
    } else if (star !== -1) {
      p = star + 1;
      match += 1;
      v = match;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p += 1;
  return p === pattern.length;
}

function matchGoPrefixPattern(rawPattern, modPath) {
  const pattern = String(rawPattern ?? "").trim().replace(/\/+$/, "").toLowerCase();
  const target = String(modPath ?? "").trim().replace(/\/+$/, "").toLowerCase();
  if (!pattern || !target) return false;
  const patParts = pattern.split("/");
  const modParts = target.split("/");
  if (modParts.length < patParts.length) return false;
  for (let i = 0; i < patParts.length; i += 1) {
    if (!matchGoGlobSegment(patParts[i], modParts[i])) return false;
  }
  return true;
}

function isStrictPublicGoProxyUrl(rawUrl) {
  const cleaned = unquoteScalar(String(rawUrl ?? "")).trim();
  if (!cleaned) return false;
  try {
    const u = new URL(cleaned);
    return (
      u.protocol === "https:" &&
      u.hostname.toLowerCase() === "proxy.golang.org" &&
      u.port === "" &&
      u.username === "" &&
      u.password === "" &&
      (u.pathname === "" || u.pathname === "/") &&
      u.search === "" &&
      u.hash === ""
    );
  } catch {
    return false;
  }
}

export function isGoModulePrivateByEnv(modPath, env = typeof process !== "undefined" ? process.env : {}) {
  if (!env || typeof env !== "object") return false;
  const rawProxy = typeof env.GOPROXY === "string" ? env.GOPROXY.trim() : "";
  if (rawProxy) {
    const tokens = rawProxy.split(/[,|]/).map((s) => s.trim()).filter(Boolean);
    if (tokens.length > 0) {
      let sawNonOff = false;
      for (const tok of tokens) {
        const lower = tok.toLowerCase();
        if (lower === "off") continue;
        sawNonOff = true;
        if (lower === "direct") continue;
        if (!isStrictPublicGoProxyUrl(tok)) return true;
      }
      if (!sawNonOff) return true;
    }
  }
  for (const key of ["GOPRIVATE", "GONOPROXY", "GONOSUMDB"]) {
    const raw = env[key];
    if (typeof raw !== "string" || !raw.trim()) continue;
    for (const pattern of raw.split(",")) {
      if (matchGoPrefixPattern(pattern, modPath)) return true;
    }
  }
  return false;
}

// Parses Go go.mod direct require lines (excludes // indirect and any module overridden by replace).
// go.mod does not prove public registry provenance, so non-private modules stay unproven until
// explicitly allowed via --allow <module> or --public-registry (replace and GOPRIVATE always block).
export function parseGoModFile(rawText, options = {}) {
  assertByteCap(rawText, "go.mod", options.maxBytes);
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  if (!lines.some((l) => /^\s*module\s+\S+/.test(l))) {
    throw new Error("Invalid go.mod: missing module directive.");
  }

  const replaced = new Set();
  const rawRequires = [];
  let mode = "none";

  const addReplaceLine = (lineBody) => {
    const mod = lineBody.trim().split(/\s+/)[0];
    if (mod && mod !== "=>" && mod !== ")") replaced.add(mod);
  };

  for (const rawLine of lines) {
    const idx = rawLine.indexOf("//");
    const code = (idx >= 0 ? rawLine.slice(0, idx) : rawLine).trim();
    const comment = idx >= 0 ? rawLine.slice(idx + 2).trim().toLowerCase() : "";
    if (!code) continue;

    if (mode !== "none") {
      if (code === ")") { mode = "none"; continue; }
      const closing = code.endsWith(")");
      const inner = closing ? code.slice(0, -1).trim() : code;
      if (inner) {
        if (mode === "require" && !comment.includes("indirect")) {
          const parts = inner.split(/\s+/).filter(Boolean);
          if (parts.length >= 2) rawRequires.push([parts[0], parts[1]]);
        } else if (mode === "replace") {
          addReplaceLine(inner);
        }
      }
      if (closing) mode = "none";
      continue;
    }

    const reqBlockMatch = /^require\s*\((.*)$/.exec(code);
    if (reqBlockMatch) {
      const rest = reqBlockMatch[1].trim();
      if (rest.endsWith(")")) {
        const inner = rest.slice(0, -1).trim();
        if (inner && !comment.includes("indirect")) {
          const parts = inner.split(/\s+/).filter(Boolean);
          if (parts.length >= 2) rawRequires.push([parts[0], parts[1]]);
        }
      } else {
        mode = "require";
        if (rest && !comment.includes("indirect")) {
          const parts = rest.split(/\s+/).filter(Boolean);
          if (parts.length >= 2) rawRequires.push([parts[0], parts[1]]);
        }
      }
      continue;
    }

    const repBlockMatch = /^replace\s*\((.*)$/.exec(code);
    if (repBlockMatch) {
      const rest = repBlockMatch[1].trim();
      if (rest.endsWith(")")) {
        addReplaceLine(rest.slice(0, -1));
      } else {
        mode = "replace";
        if (rest) addReplaceLine(rest);
      }
      continue;
    }

    if (/^require\s+/.test(code) && !comment.includes("indirect")) {
      const parts = code.replace(/^require\s+/, "").trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 2) rawRequires.push([parts[0], parts[1]]);
      continue;
    }
    if (/^replace\s+/.test(code)) {
      addReplaceLine(code.replace(/^replace\s+/, ""));
    }
  }

  const directDeclared = new Map();
  const directInstalled = new Map();
  for (const [mod, ver] of rawRequires) {
    const isReplaced = replaced.has(mod);
    const isValidMod = !isReplaced && VALID_GO_MOD_RE.test(mod);
    const isPrivateByEnv = isGoModulePrivateByEnv(mod, options.env);
    const isPrivateConfirmed = isReplaced || !isValidMod || isPrivateByEnv;
    const sem = parseStableVersion(ver, "go");
    directDeclared.set(mod, ver);
    directInstalled.set(mod, {
      ecosystem: "go",
      name: mod,
      declaredSpec: ver,
      version: ver,
      stableSemver: sem,
      isScoped: false,
      isPrivateConfirmed,
      isProvenPublic: false,
      isPublicRegistry: false,
      isPublic: false,
      excludedReason: isReplaced
        ? "go_replace_local"
        : isPrivateByEnv
          ? "go_private_env"
          : !isValidMod
            ? "non_public_registry"
            : !sem
              ? "prerelease_or_non_semver"
              : "unproven_public_registry",
    });
  }

  return {
    ecosystem: "go",
    lockfileKind: "go.mod",
    packageEntryCount: directInstalled.size,
    directCount: directDeclared.size,
    directDeclared,
    directInstalled,
    multiMajorPackages: [],
  };
}
