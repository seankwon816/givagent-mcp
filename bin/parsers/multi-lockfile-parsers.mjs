// Zero-dependency local parsers for 6 lockfile/manifest formats:
// package-lock.json (npm), pnpm-lock.yaml (npm), uv.lock (pypi), requirements.txt (pypi),
// Cargo.lock (cargo), and go.mod (go). Enforces 2 MiB size cap and strict public-registry
// filtering so private/workspace/path/git packages never leave the local machine.

import { isVerifiedPublicGoModule, isVerifiedPublicNpmScope } from "./public-scopes.mjs";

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
      }
    }
    if (
      /\b(?:directory|repo|commit)\s*:/i.test(trimmed) ||
      /\btype\s*:\s*['"]?(?:git|directory)['"]?(?:[\s,}]|$)/i.test(trimmed)
    ) {
      markNonPublic();
    }
  }

  return { nonPublicNames, nonPublicExact };
}

// Parses pnpm-lock.yaml (v6 and v9) across root and sub-workspace importers.
export function parsePnpmLockfile(rawText, options = {}) {
  assertByteCap(rawText, "pnpm-lock.yaml", options.maxBytes);
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  if (!lines.some((l) => /^lockfileVersion\s*:/.test(l.trim()))) {
    throw new Error("Invalid pnpm-lock.yaml: missing lockfileVersion header.");
  }

  const { nonPublicNames, nonPublicExact } = collectNonPublicPnpmResolutions(lines);
  const directDeclared = new Map();
  const directInstalled = new Map();
  const majorsByPackage = new Map();
  const allPublicRegistryByPackage = new Map();
  let inImporters = false;
  let inImporter = false;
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

    const strippedVer = stripPnpmPeerSuffix(verRaw);
    const isScoped = name.startsWith("@");
    const hasPrivateTarball =
      nonPublicNames.has(name) || (strippedVer ? nonPublicExact.has(`${name}@${strippedVer}`) : false);
    const isNonPublic =
      hasPrivateTarball ||
      isNonPublicNpmSpecifier(spec) ||
      isNonPublicNpmSpecifier(strippedVer) ||
      strippedVer.includes("/") ||
      !VALID_NPM_NAME_RE.test(name);
    const cleanedVer = isNonPublic ? "" : strippedVer;
    const sem = cleanedVer ? parseStableVersion(cleanedVer, "npm") : null;
    const isPublicRegistry = !isNonPublic;
    const scopeAllowed = !isScoped || isVerifiedPublicNpmScope(name);

    const prevAllPub = allPublicRegistryByPackage.get(name);
    allPublicRegistryByPackage.set(name, prevAllPub === undefined ? isPublicRegistry : prevAllPub && isPublicRegistry);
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
      declaredSpec: spec || null,
      version: cleanedVer || verRaw || null,
      stableSemver: sem,
      isScoped,
      isPublicRegistry,
      isPublic: isPublicRegistry && scopeAllowed,
      excludedReason: isNonPublic
        ? spec.startsWith("workspace:") || verRaw.startsWith("link:")
          ? "workspace_or_link"
          : spec.startsWith("npm:")
            ? "npm_alias"
            : "non_public_registry"
        : !scopeAllowed
          ? "scoped_requires_allowlist"
          : !sem
            ? "prerelease_or_non_semver"
            : null,
    };

    const existing = directInstalled.get(name);
    if (!existing) {
      directDeclared.set(name, spec || verRaw);
      directInstalled.set(name, entry);
      return;
    }
    // If any workspace importer uses a non-public resolution for this package, keep it blocked.
    if (!entry.isPublicRegistry) {
      directDeclared.set(name, spec || verRaw);
      directInstalled.set(name, entry);
      return;
    }
    if (!existing.isPublicRegistry) return;
    if (entry.stableSemver && (!existing.stableSemver || compareStableVersion(entry.stableSemver, existing.stableSemver) > 0)) {
      directDeclared.set(name, spec || verRaw);
      directInstalled.set(name, entry);
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      flushPkg();
      inImporters = trimmed === "importers:";
      inImporter = false;
      importerIndent = -1;
      sectionIndent = -1;
      depIndent = -1;
      // Legacy pnpm v6 single-project root dependencies directly at top level
      if (trimmed === "dependencies:" || trimmed === "devDependencies:") {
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
      if (trimmed === "dependencies:" || trimmed === "devDependencies:") {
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

function hasNonPublicPipIndexOptions(lines) {
  for (const rawLine of lines) {
    const code = rawLine.split("#")[0]?.trim() ?? "";
    if (!code) continue;
    const tokens = tokenizeShellWords(code);
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      const lower = tok.toLowerCase();
      if (
        lower === "-f" ||
        lower === "--find-links" ||
        lower.startsWith("--find-links=") ||
        (lower.startsWith("-f") && tok.length > 2)
      ) {
        return true;
      }
      if (lower === "-i" || lower === "--index-url" || lower === "--extra-index-url") {
        const nextVal = tokens[i + 1] ?? "";
        i += 1;
        if (!isStrictPublicPypiSimpleUrl(nextVal)) return true;
        continue;
      }
      if (lower.startsWith("--index-url=") || lower.startsWith("--extra-index-url=")) {
        const val = tok.slice(tok.indexOf("=") + 1);
        if (!isStrictPublicPypiSimpleUrl(val)) return true;
        continue;
      }
      if (lower.startsWith("-i") && tok.length > 2 && !lower.startsWith("-i-")) {
        const rawVal = tok.startsWith("-i=") || tok.startsWith("-I=") ? tok.slice(3) : tok.slice(2);
        if (!isStrictPublicPypiSimpleUrl(rawVal)) return true;
      }
    }
  }
  return false;
}

// Parses pinned requirements.txt (exact pkg==x.y.z entries only; skips custom indexes/VCS/local paths).
export function parseRequirementsTxt(rawText, options = {}) {
  assertByteCap(rawText, "requirements.txt", options.maxBytes);
  const joined = rawText.replace(/\r\n/g, "\n").replace(/\\\n/g, " ");
  const lines = joined.split("\n");
  const hasCustomIndex = hasNonPublicPipIndexOptions(lines);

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
    const isPublicRegistry = !hasCustomIndex;
    directDeclared.set(normName, `==${rawVer}`);
    directInstalled.set(normName, {
      ecosystem: "pypi",
      name: normName,
      declaredSpec: `==${rawVer}`,
      version: rawVer,
      stableSemver: sem,
      isScoped: false,
      isPublicRegistry,
      isPublic: isPublicRegistry,
      excludedReason: !isPublicRegistry ? "custom_index_url" : !sem ? "prerelease_or_non_semver" : null,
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
          rootDeps.push({ name: m[1].toLowerCase(), version: m[2] ? m[2].trim() : null });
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
  const targets =
    rootDeps.length > 0
      ? rootDeps
      : [...allCratesByName.keys()].map((name) => ({ name, version: null }));

  for (const dep of targets) {
    const candidates = allCratesByName.get(dep.name);
    const entry = pickBestEntry(candidates, dep.version);
    if (!entry) continue;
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
    multiMajorPackages,
  };
}

// Parses Go go.mod direct require lines (excludes // indirect and any module overridden by replace).
// Uses strict public Go module allowlist so private github.com/<company>/<repo> paths never leak.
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
    const isVerifiedPublic = isValidMod && isVerifiedPublicGoModule(mod);
    const sem = parseStableVersion(ver, "go");
    directDeclared.set(mod, ver);
    directInstalled.set(mod, {
      ecosystem: "go",
      name: mod,
      declaredSpec: ver,
      version: ver,
      stableSemver: sem,
      isScoped: false,
      isPublicRegistry: isValidMod,
      isPublic: isVerifiedPublic,
      excludedReason: isReplaced
        ? "go_replace_local"
        : !isValidMod
          ? "non_public_registry"
          : !isVerifiedPublic
            ? "go_module_requires_allowlist"
            : !sem
              ? "prerelease_or_non_semver"
              : null,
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
