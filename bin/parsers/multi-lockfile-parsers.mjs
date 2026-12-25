// Zero-dependency local parsers for 6 lockfile/manifest formats:
// package-lock.json (npm), pnpm-lock.yaml (npm), uv.lock (pypi), requirements.txt (pypi),
// Cargo.lock (cargo), and go.mod (go). Enforces 2 MiB size cap and strict public-registry
// filtering so private/workspace/path/git packages never leave the local machine.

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

// Parses pnpm-lock.yaml (v6 and v9) root importer direct dependencies/devDependencies.
export function parsePnpmLockfile(rawText, options = {}) {
  assertByteCap(rawText, "pnpm-lock.yaml", options.maxBytes);
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  if (!lines.some((l) => /^lockfileVersion\s*:/.test(l.trim()))) {
    throw new Error("Invalid pnpm-lock.yaml: missing lockfileVersion header.");
  }

  const directDeclared = new Map();
  const directInstalled = new Map();
  let inImporters = false;
  let inRootImporter = false;
  let rootIndent = -1;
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

    directDeclared.set(name, spec || verRaw);
    const isScoped = name.startsWith("@");
    const isNonPublic =
      isNonPublicNpmSpecifier(spec) ||
      isNonPublicNpmSpecifier(verRaw) ||
      verRaw.includes("/") ||
      !VALID_NPM_NAME_RE.test(name);
    const cleanedVer = isNonPublic ? "" : stripPnpmPeerSuffix(verRaw);
    const sem = cleanedVer ? parseStableVersion(cleanedVer, "npm") : null;
    const isPublicRegistry = !isNonPublic;
    const scopeAllowed = !isScoped || isVerifiedPublicNpmScope(name);
    directInstalled.set(name, {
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
    });
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      flushPkg();
      inImporters = trimmed === "importers:";
      inRootImporter = false;
      rootIndent = -1;
      sectionIndent = -1;
      depIndent = -1;
      // Legacy pnpm v6 single-project root dependencies directly at top level
      if (trimmed === "dependencies:" || trimmed === "devDependencies:") {
        inRootImporter = true;
        sectionIndent = 0;
        depIndent = -1;
      }
      continue;
    }

    if (inImporters) {
      if (rootIndent === -1 || indent <= rootIndent) {
        flushPkg();
        const key = unquoteScalar(trimmed.replace(/:$/, ""));
        if (key === "." && trimmed.endsWith(":")) {
          inRootImporter = true;
          rootIndent = indent;
          sectionIndent = -1;
          depIndent = -1;
        } else {
          inRootImporter = false;
        }
        continue;
      }
    }

    if (!inRootImporter) continue;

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
        // Inline format (e.g. v6): pkg: 1.2.3 or pkg: '1.2.3(react@18)'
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

  return {
    ecosystem: "npm",
    lockfileKind: "pnpm-lock.yaml",
    packageEntryCount: directInstalled.size,
    directCount: directDeclared.size,
    directDeclared,
    directInstalled,
    multiMajorPackages: [],
  };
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
      const depBlockMatch = /^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(block);
      if (depBlockMatch) {
        const re = /name\s*=\s*["']([^"']+)["']/g;
        let m;
        while ((m = re.exec(depBlockMatch[1])) !== null) {
          rootDirectNames.add(normalizePypiName(m[1]));
        }
      }
      continue;
    }

    const regMatch = /registry\s*=\s*["']([^"']+)["']/.exec(srcInner);
    const regUrl = regMatch ? regMatch[1].trim().toLowerCase() : "";
    const isPublicPypi =
      VALID_PYPI_NAME_RE.test(normName) &&
      (regUrl === "https://pypi.org/simple" || regUrl === "https://pypi.org/simple/");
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

// Parses pinned requirements.txt (exact pkg==x.y.z entries only; skips custom indexes/VCS/local paths).
export function parseRequirementsTxt(rawText, options = {}) {
  assertByteCap(rawText, "requirements.txt", options.maxBytes);
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  const hasCustomIndex = lines.some((l) => /^\s*(?:-i|--index-url|--extra-index-url)\s+/i.test(l) && !/pypi\.org\/simple/i.test(l));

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

  const allCrates = new Map();
  const rootDeps = new Set();

  for (const block of blocks) {
    const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(block);
    const verMatch = /^\s*version\s*=\s*"([^"]+)"/m.exec(block);
    const srcMatch = /^\s*source\s*=\s*"([^"]+)"/m.exec(block);
    if (!nameMatch || !verMatch) continue;

    const name = nameMatch[1].trim().toLowerCase();
    const ver = verMatch[1].trim();
    const src = srcMatch ? srcMatch[1].trim() : "";

    // Workspace/root package has no source field; extract its direct dependencies
    if (!src) {
      const depsBlock = /^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(block);
      if (depsBlock) {
        const re = /"([a-zA-Z0-9_-]+)(?:\s+[^"]*)?"/g;
        let m;
        while ((m = re.exec(depsBlock[1])) !== null) {
          rootDeps.add(m[1].toLowerCase());
        }
      }
      continue;
    }

    const isCratesIo =
      VALID_CARGO_NAME_RE.test(name) &&
      (src === "registry+https://github.com/rust-lang/crates.io-index" ||
        src === "sparse+https://index.crates.io/");
    const sem = parseStableVersion(ver, "cargo");
    if (!allCrates.has(name)) {
      allCrates.set(name, {
        ecosystem: "cargo",
        name,
        declaredSpec: ver,
        version: ver,
        stableSemver: sem,
        isScoped: false,
        isPublicRegistry: isCratesIo,
        isPublic: isCratesIo,
        excludedReason: !isCratesIo ? "non_public_registry" : !sem ? "prerelease_or_non_semver" : null,
      });
    }
  }

  const directDeclared = new Map();
  const directInstalled = new Map();
  const names = rootDeps.size > 0 ? [...rootDeps] : [...allCrates.keys()];
  for (const name of names) {
    const entry = allCrates.get(name);
    if (!entry) continue;
    directDeclared.set(name, entry.version ?? "");
    directInstalled.set(name, entry);
  }

  return {
    ecosystem: "cargo",
    lockfileKind: "Cargo.lock",
    packageEntryCount: allCrates.size,
    directCount: directDeclared.size,
    directDeclared,
    directInstalled,
    multiMajorPackages: [],
  };
}

// Parses Go go.mod direct require lines (excludes // indirect and any module overridden by replace).
export function parseGoModFile(rawText, options = {}) {
  assertByteCap(rawText, "go.mod", options.maxBytes);
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  if (!lines.some((l) => /^\s*module\s+\S+/.test(l))) {
    throw new Error("Invalid go.mod: missing module directive.");
  }

  const replaced = new Set();
  const rawRequires = [];
  let mode = "none";

  for (const rawLine of lines) {
    const idx = rawLine.indexOf("//");
    const code = (idx >= 0 ? rawLine.slice(0, idx) : rawLine).trim();
    const comment = idx >= 0 ? rawLine.slice(idx + 2).trim().toLowerCase() : "";
    if (!code) continue;

    if (mode !== "none") {
      if (code === ")") { mode = "none"; continue; }
      if (mode === "require" && !comment.includes("indirect")) {
        const parts = code.split(/\s+/).filter(Boolean);
        if (parts.length >= 2) rawRequires.push([parts[0], parts[1]]);
      } else if (mode === "replace") {
        const mod = code.split(/\s+/)[0];
        if (mod) replaced.add(mod);
      }
      continue;
    }

    if (code.startsWith("require (")) { mode = "require"; continue; }
    if (code.startsWith("replace (")) { mode = "replace"; continue; }
    if (code.startsWith("require ") && !comment.includes("indirect")) {
      const parts = code.slice("require ".length).trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 2) rawRequires.push([parts[0], parts[1]]);
      continue;
    }
    if (code.startsWith("replace ")) {
      const mod = code.slice("replace ".length).trim().split(/\s+/)[0];
      if (mod) replaced.add(mod);
    }
  }

  const directDeclared = new Map();
  const directInstalled = new Map();
  for (const [mod, ver] of rawRequires) {
    const isReplaced = replaced.has(mod);
    const isPublicMod = !isReplaced && VALID_GO_MOD_RE.test(mod) && /^(?:github\.com|golang\.org|google\.golang\.org|gopkg\.in|go\.uber\.org|k8s\.io|sigs\.k8s\.io)\//i.test(mod);
    const sem = parseStableVersion(ver, "go");
    directDeclared.set(mod, ver);
    directInstalled.set(mod, {
      ecosystem: "go",
      name: mod,
      declaredSpec: ver,
      version: ver,
      stableSemver: sem,
      isScoped: false,
      isPublicRegistry: isPublicMod,
      isPublic: isPublicMod,
      excludedReason: isReplaced ? "go_replace_local" : !isPublicMod ? "non_public_registry" : !sem ? "prerelease_or_non_semver" : null,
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
