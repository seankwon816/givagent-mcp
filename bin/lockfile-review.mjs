// Zero-dependency multi-lockfile PR dependency review helper for givagent-mcp.
// Supports package-lock.json, pnpm-lock.yaml, uv.lock, requirements.txt, Cargo.lock, and go.mod.
// Privacy-first: local preview is default (0 network calls); --send transmits only approved
// public registry exact version pairs to GivAgent /mcp/readonly (0 calls on clean PRs).

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  compareStableVersion,
  detectLockfileKind,
  hasNonPublicPipConfigOrEnv,
  isGoModulePrivateByEnv,
  MAX_LOCKFILE_BYTES,
  parseCargoLockfile,
  parseGoModFile,
  parseNpmrcRegistryPolicy,
  parsePnpmLockfile,
  parseRequirementsTxt,
  parseStableVersion,
  parseUvLockfile,
  SUPPORTED_LOCKFILE_FILES,
} from "./parsers/multi-lockfile-parsers.mjs";
import { isVerifiedPublicNpmScope } from "./parsers/public-scopes.mjs";

export { detectLockfileKind, MAX_LOCKFILE_BYTES, SUPPORTED_LOCKFILE_FILES };

export const DEFAULT_READONLY_ENDPOINT = "https://givagent.io/mcp/readonly";
export const MAX_REMOTE_PAIRS = 5;

const VALID_NPM_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/;
const VALID_PYPI_NAME_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;
const VALID_CARGO_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/i;
const VALID_GO_MOD_RE = /^[a-z0-9.-]+\.[a-z]{2,}(?:\/[a-z0-9._-]+)+$/i;

export function parseStableSemver(raw) {
  return parseStableVersion(raw, "npm");
}

export function compareStableSemver(a, b) {
  return compareStableVersion(a, b);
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

function evaluatePairPolicy(name, allowSet, ecosystem = "npm", publicRegistry = false, regCfg = null) {
  const lower = name.toLowerCase();
  if (ecosystem === "npm") {
    const npmrcPolicy = regCfg?.npmrcPolicy ?? parseNpmrcRegistryPolicy([]);
    const scope = isScopedNpmName(name) && name.includes("/") ? name.slice(0, name.indexOf("/")).toLowerCase() : null;
    if (npmrcPolicy.defaultRegistryPrivate || (scope !== null && npmrcPolicy.privateScopes.has(scope))) {
      return {
        allowed: false,
        reason:
          npmrcPolicy.customGlobalconfigBlocked && !npmrcPolicy.customUserconfigBlocked
            ? "custom_npm_globalconfig"
            : npmrcPolicy.customUserconfigBlocked
              ? "custom_npm_userconfig"
              : "npm_private_registry",
      };
    }
  }
  if (ecosystem === "pypi" && hasNonPublicPipConfigOrEnv(regCfg?.pipConfigTexts ?? [], undefined, regCfg?.uvConfigTexts ?? [])) {
    return { allowed: false, reason: "pypi_private_registry" };
  }
  if (ecosystem === "go" && isGoModulePrivateByEnv(name)) {
    return { allowed: false, reason: "go_private_env" };
  }
  if (allowSet && allowSet.has(lower)) {
    return { allowed: true, reason: null };
  }
  if (allowSet && !publicRegistry) {
    return { allowed: false, reason: "not_in_allowlist" };
  }
  if (ecosystem === "npm" && isScopedNpmName(name) && !isVerifiedPublicNpmScope(name)) {
    return { allowed: false, reason: "scoped_requires_allowlist" };
  }
  if (ecosystem === "go" && !publicRegistry) {
    return { allowed: false, reason: "go_module_requires_allowlist" };
  }
  return { allowed: true, reason: null };
}

export function readBoundedLockfileFromDisk(filePath, maxBytes = MAX_LOCKFILE_BYTES) {
  const st = statSync(filePath);
  if (st.size > maxBytes) {
    throw new Error(`${filePath} exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB local cap (${st.size} bytes).`);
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
    throw new Error(`Unsupported lockfileVersion (${String(parsed.lockfileVersion ?? "missing")}); npm lockfile v2/v3 is required.`);
  }
  const packages = parsed.packages;
  if (!packages || typeof packages !== "object" || Array.isArray(packages)) {
    throw new Error("package-lock.json is missing the v3 packages map.");
  }

  const rootEntry = packages[""] && typeof packages[""] === "object" ? packages[""] : {};
  const directDeclared = new Map();
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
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
      const scopeDefaultOk = !isScoped || isVerifiedPublicNpmScope(pkgName);
      directInstalled.set(pkgName, {
        ecosystem: "npm",
        name: pkgName,
        declaredSpec: directDeclared.get(pkgName) ?? null,
        version: typeof meta.version === "string" ? meta.version.trim() : null,
        stableSemver: sem,
        isScoped,
        isPrivateConfirmed: !isPublicRegistry,
        isProvenPublic: isPublicRegistry,
        isPublicRegistry,
        isPublic: isPublicRegistry && scopeDefaultOk,
        excludedReason: isLink
          ? "workspace_or_link"
          : isAlias
            ? "npm_alias"
            : !isSafeNpmName(pkgName)
              ? "invalid_name"
              : !isPublicNpmResolvedUrl(meta.resolved)
                ? "non_public_registry"
                : !scopeDefaultOk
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
    ecosystem: "npm",
    lockfileKind: "package-lock.json",
    lockfileVersion: parsed.lockfileVersion,
    packageEntryCount,
    directCount: directDeclared.size,
    directDeclared,
    directInstalled,
    multiMajorPackages,
  };
}

export function parseAnyLockfile(rawText, kind, options = {}) {
  if (kind === "package-lock.json") return parseNpmLockfileV3(rawText, options);
  if (kind === "pnpm-lock.yaml") return parsePnpmLockfile(rawText, options);
  if (kind === "uv.lock") return parseUvLockfile(rawText, options);
  if (kind === "requirements.txt") return parseRequirementsTxt(rawText, options);
  if (kind === "Cargo.lock") return parseCargoLockfile(rawText, options);
  if (kind === "go.mod") return parseGoModFile(rawText, options);
  throw new Error(`Unsupported lockfile type "${String(kind)}". Supported: ${SUPPORTED_LOCKFILE_FILES.join(", ")}.`);
}

const PRIVATE_CONFIRMED_KEYS_BY_SUMMARY = new WeakMap();

function isConfirmedPrivateReason(reason) {
  return Boolean(
    reason &&
      reason !== "unproven_public_registry" &&
      reason !== "prerelease_or_non_semver" &&
      reason !== "not_in_allowlist" &&
      reason !== "excluded_by_allowlist" &&
      reason !== "missing_lockfile_entry",
  );
}

export function diffDirectLockfileVersions(baseLock, headLock, options = {}) {
  const allowSet = normalizeAllowSet(options.allowPackages);
  const publicRegistry = Boolean(options.publicRegistry);
  const ecosystem = headLock.ecosystem ?? baseLock.ecosystem ?? "npm";
  const lockfileKind = headLock.lockfileKind ?? baseLock.lockfileKind ?? "package-lock.json";

  const upgraded = [];
  const downgraded = [];
  const added = [];
  const removed = [];
  const declarationOnly = [];
  const excluded = [];

  const allDirectNames = [
    ...new Set([...baseLock.directDeclared.keys(), ...headLock.directDeclared.keys()]),
  ].sort();

  const evaluateExportEligibility = (name, inst) => {
    if (!inst) return { allowed: false, reason: "missing_lockfile_entry" };
    const isPrivateConfirmed =
      typeof inst.isPrivateConfirmed === "boolean" ? inst.isPrivateConfirmed : !inst.isPublicRegistry;
    // Confirmed private signals ALWAYS win over --allow and --public-registry.
    if (isPrivateConfirmed) {
      return { allowed: false, reason: inst.excludedReason ?? "non_public_registry" };
    }
    const lower = name.toLowerCase();
    if (allowSet && allowSet.has(lower)) {
      if (!inst.stableSemver) return { allowed: false, reason: "prerelease_or_non_semver" };
      return { allowed: true, reason: null };
    }
    if (allowSet && !publicRegistry) {
      return { allowed: false, reason: "not_in_allowlist" };
    }
    if (ecosystem === "npm" && isScopedNpmName(name) && !isVerifiedPublicNpmScope(name)) {
      return { allowed: false, reason: "scoped_requires_allowlist" };
    }
    const isProvenPublic =
      typeof inst.isProvenPublic === "boolean" ? inst.isProvenPublic : Boolean(inst.isPublicRegistry);
    if (!isProvenPublic && !publicRegistry) {
      return { allowed: false, reason: "unproven_public_registry" };
    }
    if (!inst.stableSemver) return { allowed: false, reason: "prerelease_or_non_semver" };
    return { allowed: true, reason: null };
  };

  const privateConfirmedKeys = new Set();
  const recordPrivateIfConfirmed = (pkgName, reason) => {
    if (isConfirmedPrivateReason(reason)) {
      privateConfirmedKeys.add(`${ecosystem}:${String(pkgName).toLowerCase()}`);
    }
  };

  for (const name of allDirectNames) {
    const baseSpec = baseLock.directDeclared.get(name) ?? null;
    const headSpec = headLock.directDeclared.get(name) ?? null;
    const baseInst = baseLock.directInstalled.get(name) ?? null;
    const headInst = headLock.directInstalled.get(name) ?? null;

    if (baseSpec === null && headSpec !== null) {
      const check = evaluateExportEligibility(name, headInst);
      if (check.allowed) added.push({ ecosystem, name, version: headInst.stableSemver.raw, isPublic: true });
      else {
        recordPrivateIfConfirmed(name, check.reason);
        excluded.push({ reason: check.reason });
      }
      continue;
    }
    if (baseSpec !== null && headSpec === null) {
      const check = evaluateExportEligibility(name, baseInst);
      if (check.allowed) removed.push({ ecosystem, name, version: baseInst.stableSemver.raw, isPublic: true });
      else {
        recordPrivateIfConfirmed(name, check.reason);
        excluded.push({ reason: check.reason });
      }
      continue;
    }

    const baseTracks = baseLock.directVersions?.get(name);
    const headTracks = headLock.directVersions?.get(name);
    if (baseTracks && headTracks && (baseTracks.size > 1 || headTracks.size > 1)) {
      const privateTrack = [...baseTracks.values(), ...headTracks.values()].find((e) =>
        typeof e.isPrivateConfirmed === "boolean" ? e.isPrivateConfirmed : !e.isPublicRegistry,
      );
      if (privateTrack) {
        const reason = privateTrack.excludedReason ?? "non_public_registry";
        recordPrivateIfConfirmed(name, reason);
        excluded.push({ reason });
        continue;
      }
      const seenDiffKeys = new Set();
      const matchedBaseKeys = new Set();
      const matchedHeadKeys = new Set();
      const compareTrackPair = (bEntry, hEntry) => {
        if (!bEntry || !hEntry || bEntry.version === hEntry.version) return;
        const bCheck = evaluateExportEligibility(name, bEntry);
        const hCheck = evaluateExportEligibility(name, hEntry);
        if (!bCheck.allowed || !hCheck.allowed) {
          const reason = !hCheck.allowed ? hCheck.reason : bCheck.reason;
          recordPrivateIfConfirmed(name, reason);
          excluded.push({ reason });
          return;
        }
        const diffKey = `${bEntry.stableSemver.raw}->${hEntry.stableSemver.raw}`;
        if (seenDiffKeys.has(diffKey)) return;
        seenDiffKeys.add(diffKey);
        const cmp = compareStableVersion(bEntry.stableSemver, hEntry.stableSemver);
        if (cmp < 0) {
          upgraded.push({ ecosystem, name, fromVersion: bEntry.stableSemver.raw, toVersion: hEntry.stableSemver.raw });
        } else if (cmp > 0) {
          downgraded.push({ ecosystem, name, fromVersion: bEntry.stableSemver.raw, toVersion: hEntry.stableSemver.raw });
        }
      };

      for (const [tKey, bEntry] of baseTracks.entries()) {
        const hEntry = headTracks.get(tKey);
        if (!hEntry) continue;
        matchedBaseKeys.add(tKey);
        matchedHeadKeys.add(tKey);
        compareTrackPair(bEntry, hEntry);
      }

      // Cross-major/cross-track upgrade within the same workspace importer or Cargo workspace member.
      const unmatchedBaseByOwner = new Map();
      for (const [tKey, bEntry] of baseTracks.entries()) {
        if (matchedBaseKeys.has(tKey)) continue;
        const owner = bEntry.owner ?? "root";
        const arr = unmatchedBaseByOwner.get(owner) ?? [];
        arr.push(bEntry);
        unmatchedBaseByOwner.set(owner, arr);
      }
      const unmatchedHeadByOwner = new Map();
      for (const [tKey, hEntry] of headTracks.entries()) {
        if (matchedHeadKeys.has(tKey)) continue;
        const owner = hEntry.owner ?? "root";
        const arr = unmatchedHeadByOwner.get(owner) ?? [];
        arr.push(hEntry);
        unmatchedHeadByOwner.set(owner, arr);
      }
      const baseAllByOwner = new Map();
      for (const bEntry of baseTracks.values()) {
        const owner = bEntry.owner ?? "root";
        const arr = baseAllByOwner.get(owner) ?? [];
        arr.push(bEntry);
        baseAllByOwner.set(owner, arr);
      }
      const headAllByOwner = new Map();
      for (const hEntry of headTracks.values()) {
        const owner = hEntry.owner ?? "root";
        const arr = headAllByOwner.get(owner) ?? [];
        arr.push(hEntry);
        headAllByOwner.set(owner, arr);
      }
      for (const [owner, bList] of unmatchedBaseByOwner.entries()) {
        const hList = unmatchedHeadByOwner.get(owner);
        if (hList && bList.length > 0 && bList.length === hList.length) {
          const sortedB = [...bList].sort((a, b) =>
            a.stableSemver && b.stableSemver ? compareStableVersion(a.stableSemver, b.stableSemver) : 0,
          );
          const sortedH = [...hList].sort((a, b) =>
            a.stableSemver && b.stableSemver ? compareStableVersion(a.stableSemver, b.stableSemver) : 0,
          );
          for (let idx = 0; idx < sortedB.length; idx += 1) {
            compareTrackPair(sortedB[idx], sortedH[idx]);
          }
          continue;
        }
        // Single workspace member consolidating multiple versions of the same package into fewer remaining versions.
        const ownerBaseAll = baseAllByOwner.get(owner) ?? [];
        const ownerHeadAll = headAllByOwner.get(owner) ?? [];
        if (ownerBaseAll.length > 1 && ownerHeadAll.length >= 1 && ownerHeadAll.length < ownerBaseAll.length) {
          const sortedHeads = [...ownerHeadAll].sort((a, b) =>
            a.stableSemver && b.stableSemver ? compareStableVersion(a.stableSemver, b.stableSemver) : 0,
          );
          for (const bEntry of bList) {
            if (!bEntry.stableSemver) continue;
            const targetHead =
              sortedHeads.length === 1
                ? sortedHeads[0]
                : sortedHeads.find((h) => h.stableSemver && compareStableVersion(h.stableSemver, bEntry.stableSemver) > 0) ?? null;
            if (targetHead) compareTrackPair(bEntry, targetHead);
          }
        }
      }
      continue;
    }

    const baseVer = baseInst?.version ?? null;
    const headVer = headInst?.version ?? null;
    if (baseVer === headVer) {
      const baseCheck = evaluateExportEligibility(name, baseInst);
      const headCheck = evaluateExportEligibility(name, headInst);
      if (!baseCheck.allowed) recordPrivateIfConfirmed(name, baseCheck.reason);
      if (!headCheck.allowed) recordPrivateIfConfirmed(name, headCheck.reason);
      if (baseSpec !== headSpec) {
        if (
          baseCheck.allowed &&
          headCheck.allowed &&
          isSafeDeclarationSpec(baseSpec) &&
          isSafeDeclarationSpec(headSpec)
        ) {
          declarationOnly.push({ ecosystem, name, fromSpec: baseSpec, toSpec: headSpec, installedVersion: headVer });
        } else {
          const reason = !headCheck.allowed ? headCheck.reason : !baseCheck.allowed ? baseCheck.reason : "non_public_spec";
          recordPrivateIfConfirmed(name, reason);
          excluded.push({ reason });
        }
      }
      continue;
    }

    const baseCheck = evaluateExportEligibility(name, baseInst);
    const headCheck = evaluateExportEligibility(name, headInst);
    if (!baseCheck.allowed || !headCheck.allowed) {
      const reason = !headCheck.allowed ? headCheck.reason : baseCheck.reason;
      recordPrivateIfConfirmed(name, reason);
      excluded.push({ reason });
      continue;
    }

    const cmp = compareStableVersion(baseInst.stableSemver, headInst.stableSemver);
    if (cmp < 0) {
      upgraded.push({ ecosystem, name, fromVersion: baseInst.stableSemver.raw, toVersion: headInst.stableSemver.raw });
    } else if (cmp > 0) {
      downgraded.push({ ecosystem, name, fromVersion: baseInst.stableSemver.raw, toVersion: headInst.stableSemver.raw });
    }
  }

  const publicMultiMajor = (headLock.multiMajorPackages ?? [])
    .filter((m) => {
      if (!m.allPublicRegistry) return false;
      const directCheck = evaluateExportEligibility(m.name, headLock.directInstalled.get(m.name) ?? null);
      return directCheck.allowed;
    })
    .map(({ name, majors }) => ({ name, majors }));

  const summary = {
    ecosystem,
    lockfileKind,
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
  PRIVATE_CONFIRMED_KEYS_BY_SUMMARY.set(summary, privateConfirmedKeys);
  return summary;
}

function countByReason(entries) {
  const counts = {};
  for (const item of entries) counts[item.reason] = (counts[item.reason] ?? 0) + 1;
  return counts;
}

export function parsePairSpec(rawPair) {
  const parts = String(rawPair ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 2) {
    throw new Error('Expected --pair "<eco>:<pkg>@<from>,<eco>:<pkg>@<to>" (npm, pypi, cargo, go).');
  }
  const parseOne = (item) => {
    const colon = item.indexOf(":");
    if (colon <= 0) throw new Error(`Missing ecosystem prefix in --pair: "${item}"`);
    const ecosystem = item.slice(0, colon).trim().toLowerCase();
    if (!["npm", "pypi", "cargo", "go"].includes(ecosystem)) {
      throw new Error(`Unsupported ecosystem "${ecosystem}" in --pair (supported: npm, pypi, cargo, go).`);
    }
    const rest = item.slice(colon + 1);
    const at = rest.lastIndexOf("@");
    if (at <= 0 || at >= rest.length - 1) throw new Error(`Missing exact version in --pair item: "${item}"`);
    const rawName = rest.slice(0, at).trim();
    const name = ecosystem === "go" ? rawName : rawName.toLowerCase();
    const validName =
      ecosystem === "npm" ? isSafeNpmName(name)
        : ecosystem === "pypi" ? VALID_PYPI_NAME_RE.test(name)
          : ecosystem === "cargo" ? VALID_CARGO_NAME_RE.test(name)
            : VALID_GO_MOD_RE.test(name);
    const sem = parseStableVersion(rest.slice(at + 1), ecosystem);
    if (!validName || !sem) throw new Error(`Invalid ${ecosystem} package or stable version in --pair: "${item}"`);
    return { ecosystem, name, version: sem.raw, sem };
  };
  const from = parseOne(parts[0]);
  const to = parseOne(parts[1]);
  if (from.ecosystem !== to.ecosystem) throw new Error(`Pair ecosystems do not match: "${from.ecosystem}" vs "${to.ecosystem}".`);
  if (from.name.toLowerCase() !== to.name.toLowerCase()) throw new Error(`Pair packages do not match: "${from.name}" vs "${to.name}".`);
  if (compareStableVersion(from.sem, to.sem) >= 0) {
    throw new Error(`Pair must be ascending (from < to): ${from.version} -> ${to.version}.`);
  }
  return { ecosystem: from.ecosystem, name: from.name, fromVersion: from.version, toVersion: to.version };
}

function readOptionalBoundedFile(filePath, maxBytes = 65_536) {
  try {
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function tryReadGitFileAtRef(ref, relPath) {
  try {
    return readGitFileAtRef(ref, relPath);
  } catch {
    return null;
  }
}

function gitCommitExists(ref) {
  if (!/^[a-zA-Z0-9._/~^-]{1,120}$/.test(ref) || ref.startsWith("-")) return false;
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], { stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

function gitPathExistsAtRef(ref, relPath) {
  if (!gitCommitExists(ref)) return false;
  if (!relPath || relPath.includes("..") || relPath.startsWith("/") || relPath.startsWith("-")) return false;
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}:${relPath}`], { stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

function safeRealPath(p) {
  const resolved = resolve(p);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function findGitTopLevelDir(startDir) {
  try {
    const out = execFileSync("git", ["-C", startDir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out ? safeRealPath(out) : null;
  } catch {
    return null;
  }
}

function collectAncestorDirs(startDir, homeDirReal) {
  const dirs = [];
  let cur = resolve(startDir);
  if (!existsSync(cur)) {
    let probe = cur;
    for (let i = 0; i < 8; i += 1) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
      if (existsSync(probe)) {
        cur = probe;
        break;
      }
    }
  }
  cur = safeRealPath(cur);
  const gitRoot = existsSync(cur) ? findGitTopLevelDir(cur) : null;
  const maxSteps = gitRoot ? 24 : 10;
  for (let i = 0; i < maxSteps; i += 1) {
    if (cur === homeDirReal && cur !== gitRoot) break;
    dirs.push(cur);
    if (gitRoot && cur === gitRoot) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

function collectLocalRegistryConfigs({ lockfilePath, baseFile, headFile, baseRef, headRef }) {
  const npmrcTexts = [];
  const pnpmWorkspaceTexts = [];
  const pipConfigTexts = [];
  const uvConfigTexts = [];
  const seenFiles = new Set();
  const homeDirReal = safeRealPath(homedir());
  const homeNpmrcReal = resolve(homeDirReal, ".npmrc");
  const addDiskFile = (filePath, target, transform = null) => {
    if (!filePath) return;
    const absReal = safeRealPath(filePath);
    if (absReal === homeNpmrcReal || dirname(absReal) === homeDirReal || seenFiles.has(absReal)) return;
    seenFiles.add(absReal);
    const txt = readOptionalBoundedFile(absReal);
    if (txt) target.push(transform ? transform(txt) : txt);
  };

  const dirs = new Set();
  const seedDirs = ["."];
  for (const p of [lockfilePath, baseFile, headFile]) {
    if (typeof p === "string" && p.trim()) seedDirs.push(dirname(p));
  }
  for (const seed of seedDirs) {
    for (const anc of collectAncestorDirs(seed, homeDirReal)) dirs.add(anc);
  }
  for (const dir of dirs) {
    if (dir === homeDirReal) continue;
    addDiskFile(join(dir, ".npmrc"), npmrcTexts);
    addDiskFile(join(dir, "pnpm-workspace.yaml"), pnpmWorkspaceTexts);
    addDiskFile(join(dir, "pip.conf"), pipConfigTexts);
    addDiskFile(join(dir, "pip.ini"), pipConfigTexts);
    addDiskFile(join(dir, "uv.toml"), uvConfigTexts, (text) => ({ kind: "uv.toml", text }));
    addDiskFile(join(dir, "pyproject.toml"), uvConfigTexts, (text) => ({ kind: "pyproject.toml", text }));
  }

  for (const ref of [baseRef, headRef].filter(Boolean)) {
    const relDirs = [""];
    if (lockfilePath && lockfilePath.includes("/")) {
      const parts = lockfilePath.split("/").slice(0, -1);
      for (let i = 1; i <= parts.length; i += 1) {
        relDirs.push(parts.slice(0, i).join("/"));
      }
    }
    for (const d of relDirs) {
      const prefix = d ? `${d}/` : "";
      const npmrc = tryReadGitFileAtRef(ref, `${prefix}.npmrc`);
      if (npmrc) npmrcTexts.push(npmrc);
      const wsYaml = tryReadGitFileAtRef(ref, `${prefix}pnpm-workspace.yaml`);
      if (wsYaml) pnpmWorkspaceTexts.push(wsYaml);
      for (const pipName of ["pip.conf", "pip.ini"]) {
        const pipTxt = tryReadGitFileAtRef(ref, `${prefix}${pipName}`);
        if (pipTxt) pipConfigTexts.push(pipTxt);
      }
      const uvToml = tryReadGitFileAtRef(ref, `${prefix}uv.toml`);
      if (uvToml) uvConfigTexts.push({ kind: "uv.toml", text: uvToml });
      const pyproj = tryReadGitFileAtRef(ref, `${prefix}pyproject.toml`);
      if (pyproj) uvConfigTexts.push({ kind: "pyproject.toml", text: pyproj });
    }
  }

  return {
    npmrcPolicy: parseNpmrcRegistryPolicy(npmrcTexts, undefined, pnpmWorkspaceTexts),
    pipConfigTexts,
    uvConfigTexts,
  };
}

function ecosystemForLockfileKind(kind) {
  if (kind === "uv.lock" || kind === "requirements.txt") return "pypi";
  if (kind === "Cargo.lock") return "cargo";
  if (kind === "go.mod") return "go";
  return "npm";
}

function makeEmptyLockfile(kind, ecosystem) {
  return {
    ecosystem,
    lockfileKind: kind,
    packageEntryCount: 0,
    directCount: 0,
    directDeclared: new Map(),
    directInstalled: new Map(),
    directVersions: new Map(),
    multiMajorPackages: [],
  };
}

function readGitFileAtRef(ref, relPath) {
  if (!/^[a-zA-Z0-9._/~^-]{1,120}$/.test(ref) || ref.startsWith("-")) {
    throw new Error(`Invalid git ref: "${ref}"`);
  }
  if (!relPath || relPath.includes("..") || relPath.startsWith("/") || relPath.startsWith("-")) {
    throw new Error(`Invalid lockfile path: "${relPath}"`);
  }
  return execFileSync("git", ["show", `${ref}:${relPath}`], {
    encoding: "utf8",
    maxBuffer: MAX_LOCKFILE_BYTES + 65_536,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function formatRerunCommand(pair) {
  const eco = pair.ecosystem ?? "npm";
  const needsAllow =
    (eco === "npm" && isScopedNpmName(pair.name) && !isVerifiedPublicNpmScope(pair.name)) ||
    eco === "go";
  const allowPart = needsAllow ? ` --allow ${pair.name}` : "";
  return `npx givagent-mcp review --pair ${eco}:${pair.name}@${pair.fromVersion},${eco}:${pair.name}@${pair.toVersion}${allowPart} --send`;
}

export function parseRetryAfterSeconds(headerVal, bodyVal) {
  if (typeof bodyVal === "number" && Number.isFinite(bodyVal) && bodyVal >= 1) {
    return Math.ceil(bodyVal);
  }
  if (typeof headerVal === "string") {
    const trimmed = headerVal.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 1) return Math.ceil(parsed);
    }
  }
  return null;
}

export function classifyReviewLookupError({ httpStatus, structured, networkError } = {}) {
  if (networkError) return "upstream_failed";
  const code = typeof structured?.code === "string" ? structured.code.toUpperCase() : "";
  const status = typeof structured?.status === "string" ? structured.status.toLowerCase() : "";
  if (httpStatus === 429 || code.includes("RATE_LIMIT") || status === "rate_limited") {
    return "rate_limited";
  }
  if (
    (typeof httpStatus === "number" && httpStatus >= 500) ||
    code.includes("TIMEOUT") ||
    code.includes("UPSTREAM") ||
    code.includes("UNAVAILABLE") ||
    status === "upstream_error" ||
    status === "unavailable"
  ) {
    return "upstream_failed";
  }
  if (httpStatus === 404 || code.includes("NOT_FOUND") || status === "not_found") {
    return "not_found";
  }
  if (
    httpStatus === 400 ||
    httpStatus === 422 ||
    status === "invalid_params" ||
    status === "rejected" ||
    status === "input_too_large" ||
    code.startsWith("INVALID_") ||
    code.startsWith("DIFF_") ||
    code.startsWith("MISSING_") ||
    code.includes("MISMATCH") ||
    code.includes("UNSUPPORTED")
  ) {
    return "input_rejected";
  }
  if (!structured) return "upstream_failed";
  return "other_error";
}

export function formatLookupErrorNextAction(category, retryAfterSeconds) {
  if (category === "input_rejected") {
    return "Fix the package, version pair, ecosystem, options, or input size.";
  }
  if (category === "rate_limited") {
    const secs =
      typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 1
        ? Math.ceil(retryAfterSeconds)
        : null;
    return secs !== null
      ? `Wait ${secs}s for the rate limit to reset, then retry.`
      : "Wait a moment for the rate limit to reset, then retry.";
  }
  if (category === "not_found") {
    return "Check the exact public package name and published version.";
  }
  if (category === "upstream_failed") {
    return "Temporary upstream registry error. Wait a moment, then retry.";
  }
  return "Review the error details before trying again.";
}

export function shouldPrintRerunCommand(category) {
  return category === "rate_limited" || category === "upstream_failed";
}

export async function queryGivAgentVersionDiff(pair, options = {}) {
  const eco = pair.ecosystem ?? "npm";
  const endpoint = options.endpoint ?? DEFAULT_READONLY_ENDPOINT;
  const fetchFn = options.fetchFn ?? fetch;
  const surface = options.surfaceHeader || "ci-cli-review";
  let res;
  try {
    res = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": surface === "ci-github-action" ? "givagent-gh-action/5.4.16 (+ci)" : "givagent-mcp-review/5.4.16 (+ci)",
        "X-GivAgent-Surface": surface,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "lookup_facts",
          arguments: {
            names: [`${eco}:${pair.name}@${pair.fromVersion}`, `${eco}:${pair.name}@${pair.toVersion}`],
            fields: ["diff"],
          },
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return {
      ok: false,
      upstreamError: true,
      errorCategory: "upstream_failed",
      retryAfterSeconds: null,
      error: err instanceof Error ? err.message : "Network error",
    };
  }
  const retryAfterHeader = typeof res.headers?.get === "function" ? res.headers.get("retry-after") : null;
  if (!res.ok) {
    let bodyRetryAfter = null;
    if (res.status === 429 && typeof res.text === "function") {
      try {
        const errBody = JSON.parse(await res.text());
        bodyRetryAfter = errBody?.retry_after_seconds ?? errBody?.retryAfterSeconds ?? null;
      } catch {
        // Ignore non-JSON 429 body
      }
    }
    const retryAfterSeconds = res.status === 429 ? parseRetryAfterSeconds(retryAfterHeader, bodyRetryAfter) : null;
    const errorCategory = classifyReviewLookupError({ httpStatus: res.status, structured: {} });
    return {
      ok: false,
      upstreamError: errorCategory === "upstream_failed" || errorCategory === "rate_limited",
      errorCategory,
      retryAfterSeconds,
      error: `HTTP ${res.status} from ${endpoint}`,
    };
  }
  let raw;
  let payload;
  try {
    raw = await res.text();
    const dataLine = raw.split("\n").find((l) => l.startsWith("data:"));
    payload = JSON.parse(dataLine ? dataLine.slice(5) : raw);
  } catch (err) {
    return {
      ok: false,
      upstreamError: true,
      errorCategory: "upstream_failed",
      retryAfterSeconds: null,
      error: `Malformed JSON response from ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const result = payload && typeof payload === "object" ? payload.result : null;
  if (!result || typeof result !== "object") {
    return {
      ok: false,
      upstreamError: true,
      errorCategory: "upstream_failed",
      retryAfterSeconds: null,
      error: `Missing MCP result payload from ${endpoint}`,
    };
  }
  const text = result?.content?.[0]?.text ?? "";
  const structured = result?.structuredContent && typeof result.structuredContent === "object" ? result.structuredContent : null;
  if (result.isError === true || !structured || structured.status !== "ok") {
    const errorCategory = classifyReviewLookupError({ httpStatus: res.status, structured });
    const retryAfterSeconds =
      errorCategory === "rate_limited"
        ? parseRetryAfterSeconds(retryAfterHeader, structured?.retry_after_seconds ?? structured?.retryAfterSeconds)
        : null;
    return {
      ok: false,
      upstreamError: errorCategory === "upstream_failed" || errorCategory === "rate_limited",
      errorCategory,
      retryAfterSeconds,
      error: structured?.reason ?? (text || "Version diff failed"),
      structured: structured ?? {},
    };
  }
  if (
    structured.mode !== "version_diff" ||
    typeof structured.package !== "string" ||
    typeof structured.from_version !== "string" ||
    typeof structured.to_version !== "string"
  ) {
    return {
      ok: false,
      upstreamError: true,
      errorCategory: "upstream_failed",
      retryAfterSeconds: null,
      error: `Incomplete version diff response from ${endpoint}`,
      structured,
    };
  }
  return { ok: true, text, structured };
}

export function extractAttentionSignals(remoteResults) {
  const signals = [];
  for (const item of remoteResults) {
    if (!item.res.ok) continue;
    const s = item.res.structured ?? {};
    const eco = item.pair.ecosystem ?? s.ecosystem ?? "npm";
    const rf = s.runtime_floor ?? (s.engines_node ? { field: "engines.node", ...s.engines_node } : null);
    if (rf && rf.status === "raised") {
      signals.push({ kind: "runtime_floor_raised", pair: item.pair, eco, detail: `${rf.field} raised (${rf.from ?? "none"} -> ${rf.to ?? "none"})` });
    }
    const osv = s.osv ?? {};
    if (typeof osv.newly_introduced_count === "number" && osv.newly_introduced_count > 0) {
      signals.push({ kind: "new_osv_cve", pair: item.pair, eco, detail: `${osv.newly_introduced_count} new OSV advisory(s): ${(osv.newly_introduced_ids ?? []).join(", ")}` });
    }
    if (s.deprecated?.status === "newly_deprecated") {
      signals.push({ kind: "newly_deprecated", pair: item.pair, eco, detail: `target version is deprecated/yanked/retracted` });
    }
    if (Array.isArray(s.releases_in_window) && s.releases_in_window.length > 0) {
      signals.push({ kind: "breaking_release", pair: item.pair, eco, detail: `${s.releases_in_window.length} breaking release note(s) in window` });
    }
    if (Array.isArray(s.matched_gotchas) && s.matched_gotchas.length > 0) {
      const isSeedItem = (g) => g.origin === "curated_seed" || (typeof g.slug === "string" && g.slug.startsWith("sjk-"));
      const peerCount = s.matched_gotchas.filter((g) => !isSeedItem(g) && typeof g.confirmations === "number" && g.confirmations > 0).length;
      const seedReproCount = s.matched_gotchas.filter((g) => isSeedItem(g) && typeof g.confirmations === "number" && g.confirmations > 0).length;
      const curatedCount = s.matched_gotchas.length - peerCount;
      const label =
        peerCount === s.matched_gotchas.length
          ? `${s.matched_gotchas.length} peer-verified gotcha(s)`
          : peerCount > 0
            ? `${s.matched_gotchas.length} matched gotcha(s) (${peerCount} peer-verified, ${curatedCount} curated)`
            : seedReproCount > 0
              ? `${s.matched_gotchas.length} curated gotcha(s) (${seedReproCount} with independent reproduction)`
              : `${s.matched_gotchas.length} curated gotcha(s)`;
      signals.push({ kind: "matched_gotcha", pair: item.pair, eco, detail: `${label}: ${s.matched_gotchas.map((g) => g.slug).join(", ")}` });
    }
  }
  return signals;
}

export function buildReviewSarif({ lockfilePath, attentionSignals }) {
  return {
    version: "2.1.0",
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    runs: [
      {
        tool: {
          driver: {
            name: "GivAgent PR Dependency Review",
            version: "5.4.16",
            informationUri: "https://givagent.io",
          },
        },
        results: attentionSignals.map((sig) => {
          const locUri = sig.pair.lockfilePath || lockfilePath;
          return {
            ruleId: `givagent/${sig.kind}`,
            level: sig.kind === "new_osv_cve" ? "error" : "warning",
            message: {
              text: `${sig.eco}:${sig.pair.name} ${sig.pair.fromVersion} -> ${sig.pair.toVersion}: ${sig.detail}`,
            },
            locations: locUri
              ? [{ physicalLocation: { artifactLocation: { uri: locUri } } }]
              : [],
          };
        }),
      },
    ],
  };
}

export function renderReviewMarkdown({ diffSummary, selectedPairs, remoteResults, mode }) {
  const lockKind = diffSummary?.lockfileKind ?? "dependency lockfile";
  const lines = [`## GivAgent PR Dependency Review (${lockKind} direct deps)`];
  if (diffSummary) {
    lines.push(
      `Scope: ${diffSummary.baseDirectCount} -> ${diffSummary.headDirectCount} direct deps (${diffSummary.baseEntryCount} -> ${diffSummary.headEntryCount} entries) | ${diffSummary.upgraded.length} public upgrade(s) | ${diffSummary.excludedCount} non-public/excluded locally (never sent).`,
    );
    const customUserCfgCount = diffSummary.excludedReasons?.custom_npm_userconfig ?? 0;
    if (customUserCfgCount > 0) {
      lines.push(
        `Blocked ${customUserCfgCount} package change(s) because a custom npm userconfig env var (NPM_CONFIG_USERCONFIG or pnpm_config_userconfig) points outside ~/.npmrc. Unset it if this repo uses only public registries.`,
      );
    }
    const customGlobalCfgCount = diffSummary.excludedReasons?.custom_npm_globalconfig ?? 0;
    if (customGlobalCfgCount > 0) {
      lines.push(
        `Blocked ${customGlobalCfgCount} package change(s) because a custom npm globalconfig env var (NPM_CONFIG_GLOBALCONFIG or pnpm_config_globalconfig) points outside the default system npmrc path. Unset it if this repo uses only public registries.`,
      );
    }
    const unprovenCount = diffSummary.excludedReasons?.unproven_public_registry ?? 0;
    if (unprovenCount > 0) {
      lines.push(
        `Skipped ${unprovenCount} package change(s) because ${lockKind} does not record per-package public registry URLs. If this repo uses only public registries, pass \`--public-registry\` (CLI) or set \`public_registry: true\` (GitHub Action), or opt in per package with \`--allow <pkg>\` / \`allow_packages\`. Detected repo-local private config, registry env vars, and local/VCS entries override these options.`,
      );
    }
    if (Array.isArray(diffSummary.skippedFiles) && diffSummary.skippedFiles.length > 0) {
      lines.push(
        `Skipped ${diffSummary.skippedFiles.length} unsupported or unreadable lockfile(s): ${diffSummary.skippedFiles.join(", ")}.`,
      );
    }
    if (Array.isArray(diffSummary.multiMajorCoexistence) && diffSummary.multiMajorCoexistence.length > 0) {
      const mm = diffSummary.multiMajorCoexistence
        .slice(0, 4)
        .map((m) => `${m.name} (majors ${m.majors.join(", ")})`)
        .join("; ");
      lines.push(`Multi-major coexistence signal: ${mm}`);
    }
  }

  if (selectedPairs.length === 0) {
    lines.push(
      diffSummary?.deletedLockfile
        ? "Lockfile removed in this PR (no head lockfile to diff for upgrades). 0 network calls made."
        : diffSummary?.newlyAddedLockfile
          ? "Lockfile newly added in this PR (no base lockfile to diff for upgrades). 0 network calls made."
          : "No public direct dependency upgrades detected. 0 network calls made.",
    );
    return lines.join("\n");
  }

  if (mode === "preview") {
    lines.push("");
    lines.push("Local preview only (0 network calls). Public pairs ready to query with `--send`:");
    for (const pair of selectedPairs) {
      const eco = pair.ecosystem ?? "npm";
      lines.push(`- ${eco}:${pair.name}@${pair.fromVersion} -> ${eco}:${pair.name}@${pair.toVersion}`);
    }
    if (diffSummary && diffSummary.upgraded.length > selectedPairs.length) {
      lines.push(`- (+${diffSummary.upgraded.length - selectedPairs.length} additional upgrades omitted by max=${selectedPairs.length} cap)`);
    }
    lines.push("");
    lines.push(`Re-run with live diff: ${formatRerunCommand(selectedPairs[0])}`);
    return lines.join("\n");
  }

  for (const item of remoteResults) {
    const eco = item.pair.ecosystem ?? "npm";
    lines.push("");
    if (!item.res.ok) {
      const cat =
        item.res.errorCategory ??
        classifyReviewLookupError({
          structured: item.res.structured,
          networkError: item.res.upstreamError && !item.res.structured,
        });
      const nextAction = formatLookupErrorNextAction(
        cat,
        item.res.retryAfterSeconds ?? item.res.structured?.retry_after_seconds,
      );
      lines.push(`### ${eco}:${item.pair.name} ${item.pair.fromVersion} -> ${item.pair.toVersion}`);
      lines.push(`status: lookup failed (${item.res.error})`);
      lines.push(`next_action: ${nextAction}`);
      if (shouldPrintRerunCommand(cat)) {
        lines.push(`rerun: \`${formatRerunCommand(item.pair)}\``);
      }
      continue;
    }
    const s = item.res.structured;
    const rf = s.runtime_floor ?? (s.engines_node ? { field: "engines.node", ...s.engines_node } : { field: "runtime", status: "unknown" });
    const peers = Array.isArray(s.peer_changes) ? s.peer_changes : [];
    const deps = Array.isArray(s.dependency_changes) ? s.dependency_changes : [];
    const osv = s.osv ?? {};
    const gotchas = Array.isArray(s.matched_gotchas) ? s.matched_gotchas : [];
    const releases = Array.isArray(s.releases_in_window) ? s.releases_in_window : [];

    lines.push(`### ${eco}:${item.pair.name} ${item.pair.fromVersion} -> ${item.pair.toVersion}`);
    lines.push(`- ${rf.field}: ${rf.status ?? "unknown"} (${rf.from ?? "none"} -> ${rf.to ?? "none"})`);
    if (eco === "npm") {
      const peerLabel = peers.length > 3 ? `peers (${Math.min(3, peers.length)} of ${peers.length} shown; +${peers.length - 3} more)` : "peers";
      const peerSummary =
        peers.length === 0
          ? "no declared peer changes"
          : peers.slice(0, 3).map((p) => `${p.peer} (${p.kind}: ${p.from_range ?? "none"} -> ${p.to_range ?? "none"})`).join("; ");
      lines.push(`- ${peerLabel}: ${peerSummary}`);
    } else if (s.dependency_diff_available === false) {
      lines.push(`- deps: not supported for ${eco} (runtime floor and OSV checked)`);
    } else if (deps.length > 0) {
      const depLabel = deps.length > 3 ? `deps (${Math.min(3, deps.length)} of ${deps.length} shown; +${deps.length - 3} more)` : "deps";
      const depSummary = deps.slice(0, 3).map((d) => `${d.name} (${d.kind}: ${d.from_spec ?? "none"} -> ${d.to_spec ?? "none"})`).join("; ");
      lines.push(`- ${depLabel}: ${depSummary}`);
    }
    const osvExtras = [];
    const fromCount = typeof osv.from_advisory_count === "number" ? osv.from_advisory_count : null;
    const toCount = typeof osv.to_advisory_count === "number" ? osv.to_advisory_count : null;
    const newIds = Array.isArray(osv.newly_introduced_ids) ? osv.newly_introduced_ids : [];
    const newTotal = typeof osv.newly_introduced_count === "number" ? osv.newly_introduced_count : newIds.length;
    const resIds = Array.isArray(osv.resolved_ids) ? osv.resolved_ids : [];
    const resTotal = typeof osv.resolved_count === "number" ? osv.resolved_count : resIds.length;
    if (fromCount !== null && toCount !== null && (fromCount > 0 || toCount > 0)) {
      osvExtras.push(`${fromCount} -> ${toCount} remaining, ${resTotal} resolved, ${newTotal} new`);
    }
    if (newTotal > 0) {
      const shown = newIds.slice(0, 2).join(", ");
      const more = newTotal > 2 ? ` (+${newTotal - 2} more)` : "";
      osvExtras.push(`new (${newTotal}): ${shown}${more}`);
    }
    if (resTotal > 0) {
      const shown = resIds.slice(0, 2).join(", ");
      const more = resTotal > 2 ? ` (+${resTotal - 2} more)` : "";
      osvExtras.push(`resolved (${resTotal}): ${shown}${more}`);
    }
    const unverifiedAreas = Array.isArray(s.unverified_areas) ? s.unverified_areas : [];
    const unverifiedPart = unverifiedAreas.length > 0 ? ` | unverified: ${unverifiedAreas.join(", ")}` : "";
    lines.push(`- osv: ${osv.from_status ?? "UNCHECKED"} -> ${osv.to_status ?? "UNCHECKED"}${osvExtras.length > 0 ? ` (${osvExtras.join(" | ")})` : ""} | metadata_complete: ${String(s.metadata_complete)}${unverifiedPart}`);
    if (releases.length > 0) {
      lines.push(`- breaking: ${releases.slice(0, 2).map((r) => `[v${r.version}] ${r.summary}`).join("; ")}`);
    }
    if (gotchas.length > 0) {
      lines.push(`- gotchas: ${gotchas.slice(0, 2).map((g) => `[${g.slug}] ${g.title}`).join("; ")}`);
    }
    lines.push(`- sources: ${s.sources?.from ?? ""} | ${s.sources?.to ?? ""}`);
    lines.push(`- rerun: \`${formatRerunCommand(item.pair)}\``);
  }

  // Zero-noise viral coding-agent footer: appended ONLY when >= 1 attention signal is detected
  const attentionSignals = extractAttentionSignals(remoteResults);
  if (attentionSignals.length > 0) {
    const first = attentionSignals[0];
    const encodedPkg = encodeURIComponent(first.pair.name).replace(/%2F/gi, "/");
    lines.push("");
    lines.push("<details><summary>Verify or fix in 1 turn with Claude Code / Cursor / Codex (free, 0 keys)</summary>");
    lines.push("");
    lines.push("Connect once (read-only): `claude mcp add --transport http givagent https://givagent.io/mcp/readonly`");
    lines.push(`Prompt: \`Check diff ${first.eco}:${first.pair.name}@${first.pair.fromVersion} -> ${first.pair.toVersion} and matching gotchas via GivAgent.\``);
    lines.push(`Full receipt: https://givagent.io/pkg/${first.eco}/${encodedPkg}.md?utm_source=gh_pr_action`);
    lines.push("</details>");
  }

  return lines.join("\n");
}

export function detectChangedLockfiles(baseRef, headRef, execFn = execFileSync) {
  try {
    const out = execFn("git", ["diff", "--name-status", baseRef, headRef], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const activeFiles = [];
    const deletedFiles = [];
    for (const rawLine of out.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split("\t");
      const status = parts[0] ?? "";
      const file = status.startsWith("R") || status.startsWith("C") ? parts[2] : parts[1];
      if (!file) continue;
      if (status.startsWith("D")) deletedFiles.push(file);
      else activeFiles.push(file);
    }
    const ordered = [];
    const seen = new Set();
    const pushSupported = (list) => {
      for (const supported of SUPPORTED_LOCKFILE_FILES) {
        if (list.includes(supported) && !seen.has(supported)) {
          seen.add(supported);
          ordered.push(supported);
        }
      }
      for (const file of list) {
        const base = file.split("/").pop();
        if (base && SUPPORTED_LOCKFILE_FILES.includes(base) && !seen.has(file)) {
          seen.add(file);
          ordered.push(file);
        }
      }
    };
    pushSupported(activeFiles);
    pushSupported(deletedFiles);
    return { lockfilePaths: ordered, diffFailed: false, diffError: null };
  } catch (err) {
    return {
      lockfilePaths: [],
      diffFailed: true,
      diffError: err instanceof Error ? err.message : String(err),
    };
  }
}

function diffSingleGitLockfile(lfPath, config, allowPackages, publicRegistry) {
  const kind = detectLockfileKind(lfPath);
  if (!kind) throw new Error(`Unsupported lockfile "${lfPath}". Supported: ${SUPPORTED_LOCKFILE_FILES.join(", ")}.`);
  const regCfg = collectLocalRegistryConfigs({ lockfilePath: lfPath, baseRef: config.baseRef, headRef: config.headRef });
  const headExists = gitPathExistsAtRef(config.headRef, lfPath);
  const baseExists = gitPathExistsAtRef(config.baseRef, lfPath);
  let baseLock;
  let headLock;
  let newlyAddedLockfile = false;
  let deletedLockfile = false;
  if (!headExists && gitCommitExists(config.headRef) && baseExists) {
    try {
      baseLock = parseAnyLockfile(readGitFileAtRef(config.baseRef, lfPath), kind, regCfg);
    } catch {
      baseLock = makeEmptyLockfile(kind, ecosystemForLockfileKind(kind));
    }
    headLock = makeEmptyLockfile(kind, baseLock.ecosystem);
    deletedLockfile = true;
  } else if (!baseExists && gitCommitExists(config.baseRef) && headExists) {
    headLock = parseAnyLockfile(readGitFileAtRef(config.headRef, lfPath), kind, regCfg);
    baseLock = makeEmptyLockfile(kind, headLock.ecosystem);
    newlyAddedLockfile = true;
  } else {
    headLock = parseAnyLockfile(readGitFileAtRef(config.headRef, lfPath), kind, regCfg);
    baseLock = parseAnyLockfile(readGitFileAtRef(config.baseRef, lfPath), kind, regCfg);
  }
  const baseDiff = diffDirectLockfileVersions(baseLock, headLock, { allowPackages, publicRegistry });
  const enriched = {
    ...baseDiff,
    upgraded: baseDiff.upgraded.map((p) => ({ ...p, lockfilePath: lfPath })),
    lockfilePath: lfPath,
    ...(newlyAddedLockfile ? { newlyAddedLockfile: true } : {}),
    ...(deletedLockfile ? { deletedLockfile: true } : {}),
  };
  const privKeys = PRIVATE_CONFIRMED_KEYS_BY_SUMMARY.get(baseDiff);
  if (privKeys) PRIVATE_CONFIRMED_KEYS_BY_SUMMARY.set(enriched, privKeys);
  return enriched;
}

export async function executeReviewWorkflow(config, deps = {}) {
  const maxPairs = Math.min(MAX_REMOTE_PAIRS, Math.max(1, Number(config.maxPairs) || MAX_REMOTE_PAIRS));
  const allowSet = normalizeAllowSet(config.allowPackages);
  const publicRegistry = Boolean(config.publicRegistry);
  let diffSummary = null;
  let candidatePairs = [];
  let lockfilePath = config.lockfilePath ?? null;
  let filesDetected = 0;
  let filesReviewed = 0;
  let filesSkippedPrivate = 0;
  let filesFailedParse = 0;

  if (config.pairArg) {
    const parsedPair = parsePairSpec(config.pairArg);
    const regCfg = collectLocalRegistryConfigs({ lockfilePath });
    const policy = evaluatePairPolicy(parsedPair.name, allowSet, parsedPair.ecosystem, publicRegistry, regCfg);
    if (!policy.allowed) {
      throw new Error(
        policy.reason === "custom_npm_globalconfig"
          ? "npm package in --pair is blocked because a custom npm globalconfig env var (NPM_CONFIG_GLOBALCONFIG / pnpm_config_globalconfig) points outside the default system npmrc path."
          : policy.reason === "custom_npm_userconfig"
            ? "npm package in --pair is blocked because a custom npm userconfig env var (NPM_CONFIG_USERCONFIG / pnpm_config_userconfig) points outside ~/.npmrc."
            : policy.reason === "npm_private_registry"
            ? "npm package in --pair is blocked by private npm registry config (.npmrc / pnpm-workspace.yaml) or registry env vars."
            : policy.reason === "pypi_private_registry"
              ? "PyPI package in --pair is blocked by private pip/uv index config or env vars."
              : policy.reason === "go_private_env"
                ? "Go module in --pair is blocked by GOPRIVATE/GONOPROXY/GONOSUMDB/GOPROXY."
                : policy.reason === "scoped_requires_allowlist"
                  ? "Scoped package in --pair requires explicit consent via --allow <@scope/pkg>."
                  : policy.reason === "go_module_requires_allowlist"
                    ? "Go module in --pair requires explicit consent via --allow <module> or --public-registry."
                    : "Package in --pair is excluded by --allow.",
      );
    }
    filesDetected = 1;
    filesReviewed = 1;
    candidatePairs = [parsedPair];
  } else if (config.baseFile && config.headFile) {
    const kind = detectLockfileKind(lockfilePath || config.headFile || config.baseFile) ?? "package-lock.json";
    const regCfg = collectLocalRegistryConfigs({ lockfilePath, baseFile: config.baseFile, headFile: config.headFile });
    const baseLock = parseAnyLockfile(readBoundedLockfileFromDisk(config.baseFile), kind, regCfg);
    const headLock = parseAnyLockfile(readBoundedLockfileFromDisk(config.headFile), kind, regCfg);
    diffSummary = diffDirectLockfileVersions(baseLock, headLock, {
      allowPackages: config.allowPackages,
      publicRegistry,
    });
    filesDetected = 1;
    filesReviewed = diffSummary.upgraded.length > 0 || diffSummary.excludedCount === 0 ? 1 : 0;
    filesSkippedPrivate = diffSummary.upgraded.length === 0 && diffSummary.excludedCount > 0 ? 1 : 0;
    candidatePairs = diffSummary.upgraded;
  } else if (config.baseRef && config.headRef) {
    let targetLockfiles = Array.isArray(config.lockfilePaths) && config.lockfilePaths.length > 0
      ? config.lockfilePaths.filter(Boolean)
      : lockfilePath
        ? [lockfilePath]
        : [];
    if (targetLockfiles.length === 0) {
      const auto = detectChangedLockfiles(config.baseRef, config.headRef, deps.execFn ?? execFileSync);
      if (auto.diffFailed) {
        throw new Error(`Could not detect changed lockfiles between ${config.baseRef} and ${config.headRef}: ${auto.diffError ?? "git diff failed"}`);
      }
      targetLockfiles = auto.lockfilePaths;
    }
    filesDetected = targetLockfiles.length;
    lockfilePath = targetLockfiles[0] ?? null;

    if (targetLockfiles.length === 1) {
      diffSummary = diffSingleGitLockfile(targetLockfiles[0], config, config.allowPackages, publicRegistry);
      filesReviewed = diffSummary.upgraded.length > 0 || diffSummary.excludedCount === 0 ? 1 : 0;
      filesSkippedPrivate = diffSummary.upgraded.length === 0 && diffSummary.excludedCount > 0 ? 1 : 0;
      candidatePairs = diffSummary.upgraded;
    } else if (targetLockfiles.length > 1) {
      const perFile = [];
      const skippedFiles = [];
      let firstParseErr = null;
      for (const lf of targetLockfiles) {
        try {
          perFile.push(diffSingleGitLockfile(lf, config, config.allowPackages, publicRegistry));
        } catch (err) {
          filesFailedParse += 1;
          skippedFiles.push(lf);
          if (!firstParseErr) firstParseErr = err;
        }
      }
      if (perFile.length === 0 && firstParseErr) {
        throw firstParseErr;
      }
      const crossFilePrivateKeys = new Set();
      for (const s of perFile) {
        const privKeys = PRIVATE_CONFIRMED_KEYS_BY_SUMMARY.get(s);
        if (privKeys) {
          for (const k of privKeys) crossFilePrivateKeys.add(k);
        }
      }
      const mergedUpgraded = [];
      const seenPairKeys = new Set();
      let baseDirectCount = 0, headDirectCount = 0, baseEntryCount = 0, headEntryCount = 0, excludedCount = 0;
      const added = [], removed = [], downgraded = [], multiMajorCoexistence = [], excludedReasons = {};
      for (const s of perFile) {
        baseDirectCount += s.baseDirectCount ?? 0;
        headDirectCount += s.headDirectCount ?? 0;
        baseEntryCount += s.baseEntryCount ?? 0;
        headEntryCount += s.headEntryCount ?? 0;
        excludedCount += s.excludedCount ?? 0;
        if (s.upgraded.length > 0 || s.excludedCount === 0) filesReviewed += 1;
        else filesSkippedPrivate += 1;
        if (Array.isArray(s.added)) added.push(...s.added);
        if (Array.isArray(s.removed)) removed.push(...s.removed);
        if (Array.isArray(s.downgraded)) downgraded.push(...s.downgraded);
        if (Array.isArray(s.multiMajorCoexistence)) multiMajorCoexistence.push(...s.multiMajorCoexistence);
        for (const [k, v] of Object.entries(s.excludedReasons ?? {})) {
          excludedReasons[k] = (excludedReasons[k] ?? 0) + v;
        }
        for (const pair of s.upgraded ?? []) {
          const pkgKey = `${pair.ecosystem ?? "npm"}:${String(pair.name).toLowerCase()}`;
          if (crossFilePrivateKeys.has(pkgKey)) {
            excludedCount += 1;
            excludedReasons.cross_file_private_registry = (excludedReasons.cross_file_private_registry ?? 0) + 1;
            continue;
          }
          const key = `${pair.ecosystem ?? "npm"}:${pair.name}@${pair.fromVersion}->${pair.toVersion}`;
          if (!seenPairKeys.has(key)) {
            seenPairKeys.add(key);
            mergedUpgraded.push(pair);
          }
        }
      }
      diffSummary = {
        lockfileKind: perFile.map((s) => s.lockfilePath).join(", "),
        lockfilePaths: targetLockfiles,
        skippedFiles,
        baseDirectCount,
        headDirectCount,
        baseEntryCount,
        headEntryCount,
        upgraded: mergedUpgraded,
        downgraded,
        added,
        removed,
        multiMajorCoexistence,
        excludedCount,
        excludedReasons,
      };
      candidatePairs = mergedUpgraded;
    } else {
      diffSummary = {
        lockfileKind: "none",
        lockfilePaths: [],
        baseDirectCount: 0,
        headDirectCount: 0,
        baseEntryCount: 0,
        headEntryCount: 0,
        upgraded: [],
        downgraded: [],
        added: [],
        removed: [],
        multiMajorCoexistence: [],
        excludedCount: 0,
        excludedReasons: {},
      };
      candidatePairs = [];
    }
  } else {
    throw new Error("Provide --base <ref> --head <ref>, --base-file <f1> --head-file <f2>, or --pair <eco>:<pkg>@<from>,<eco>:<pkg>@<to>.");
  }

  const selectedPairs = candidatePairs.slice(0, maxPairs);
  const remoteResults = [];
  const runCache = new Map();
  let upstreamErrors = 0;
  let failedLookups = 0;

  if (config.send && selectedPairs.length > 0) {
    for (const pair of selectedPairs) {
      const eco = pair.ecosystem ?? "npm";
      const cacheKey = `${eco}:${pair.name}@${pair.fromVersion}->${pair.toVersion}`;
      let res = runCache.get(cacheKey);
      if (!res) {
        res = await queryGivAgentVersionDiff(pair, {
          endpoint: config.endpoint,
          fetchFn: deps.fetchFn,
          surfaceHeader: config.surfaceHeader,
        });
        runCache.set(cacheKey, res);
      }
      if (!res.ok) {
        failedLookups += 1;
        if (res.upstreamError) upstreamErrors += 1;
      }
      remoteResults.push({ pair, res });
    }
  }

  const mode = config.send ? "live" : "preview";
  const attentionSignals = extractAttentionSignals(remoteResults);
  const pairsTotalPublic = candidatePairs.length;
  const pairsReviewed = selectedPairs.length;
  const pairsCapped = Math.max(0, pairsTotalPublic - pairsReviewed);
  const pairsAdded = Array.isArray(diffSummary?.added) ? diffSummary.added.length : 0;
  const pairsRemoved = Array.isArray(diffSummary?.removed) ? diffSummary.removed.length : 0;
  const pairsExcludedPrivate = diffSummary?.excludedCount ?? 0;
  let coverageStatus = "complete";
  if (filesDetected === 0 || (pairsTotalPublic === 0 && pairsAdded === 0 && pairsRemoved === 0 && pairsExcludedPrivate === 0 && filesFailedParse === 0)) {
    coverageStatus = "no_changes";
  } else if (pairsReviewed === 0 && (pairsExcludedPrivate > 0 || filesSkippedPrivate > 0 || filesFailedParse > 0)) {
    coverageStatus = "skipped_all";
  } else if (
    pairsCapped > 0 ||
    failedLookups > 0 ||
    pairsExcludedPrivate > 0 ||
    filesSkippedPrivate > 0 ||
    filesFailedParse > 0 ||
    pairsAdded > 0 ||
    pairsRemoved > 0
  ) {
    coverageStatus = "partial";
  }
  const coverage = {
    status: coverageStatus,
    filesDetected,
    filesReviewed,
    filesSkippedPrivate,
    filesFailedParse,
    pairsTotalPublic,
    pairsReviewed,
    pairsCapped,
    pairsAdded,
    pairsRemoved,
    pairsExcludedPrivate,
    pairsFailed: failedLookups,
  };
  const markdown = renderReviewMarkdown({ diffSummary, selectedPairs, remoteResults, mode });

  if (config.sarifFile) {
    const sarif = buildReviewSarif({ lockfilePath, attentionSignals });
    writeFileSync(config.sarifFile, `${JSON.stringify(sarif, null, 2)}\n`, "utf8");
  }

  return {
    mode,
    coverageStatus,
    coverage,
    diffSummary,
    selectedPairs,
    remoteResults,
    attentionSignals,
    riskCount: attentionSignals.length,
    upstreamErrors,
    failedLookups,
    markdown,
  };
}

export async function runSelfCheckVerify(baseUrl = "https://givagent.io", version = "5.4.16", deps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/mcp/readonly`;
  const checks = [
    {
      label: "error-code diagnostic (ERR_REQUIRE_ESM)",
      tool: "find_for_task",
      args: { task: "Why does Node.js return ERR_REQUIRE_ESM?" },
      match: (t, sc) =>
        Boolean(
          sc &&
          sc.verdict === "ANSWER" &&
          sc.mode === "diagnostic" &&
          (sc.state === "verified_scope" || sc.state === "cause_only") &&
          sc.subject === "node:ERR_REQUIRE_ESM" &&
          t.includes("ERR_REQUIRE_ESM"),
        ),
    },
    {
      label: "two-version diff (npm:vite 6.3.5 -> 7.3.5)",
      tool: "lookup_facts",
      args: { names: ["npm:vite@6.3.5", "npm:vite@7.3.5"], fields: ["diff"] },
      match: (t, sc) =>
        Boolean(
          sc &&
          sc.mode === "version_diff" &&
          sc.status === "ok" &&
          sc.package === "vite" &&
          sc.from_version === "6.3.5" &&
          sc.to_version === "7.3.5" &&
          t.includes("6.3.5") &&
          t.includes("7.3.5"),
        ),
    },
  ];
  let failures = 0;
  for (const c of checks) {
    const started = Date.now();
    try {
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "User-Agent": `givagent-self-check/${version}`,
          "X-GivAgent-Surface": "cli-self-check",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: c.tool, arguments: c.args } }),
        signal: AbortSignal.timeout(10_000),
      });
      const ms = Date.now() - started;
      if (!res.ok) {
        console.log(`FAIL ${c.label} (${ms}ms) [HTTP ${res.status}]`);
        failures += 1;
        continue;
      }
      const raw = await res.text();
      const dataLine = raw.split("\n").find((l) => l.startsWith("data:"));
      const parsed = JSON.parse(dataLine ? dataLine.slice(5).trim() : raw);
      const text = parsed?.result?.content?.[0]?.text ?? "";
      const sc = parsed?.result?.structuredContent ?? null;
      const passed = !parsed?.error && !parsed?.result?.isError && c.match(text, sc);
      const failTag = sc?.status ? `status=${sc.status}` : sc?.verdict ? `verdict=${sc.verdict}` : "unexpected response";
      console.log(`${passed ? "PASS" : "FAIL"} ${c.label} (${ms}ms)${passed ? "" : ` [${failTag}]`}`);
      if (!passed) failures += 1;
    } catch (err) {
      console.log(`FAIL ${c.label} [${err instanceof Error ? err.message : String(err)}]`);
      failures += 1;
    }
  }
  if (failures === 0) {
    console.log("Server checks passed (2/2 read-only live MCP checks; local client config not inspected).");
    console.log("Next: inside your connected app, ask one real public error or two-version check to confirm the app itself calls GivAgent.");
  }
  return failures === 0 ? 0 : 1;
}

function printReviewHelp() {
  console.log(`Usage: givagent-mcp review [options]

Local-first PR dependency review for package-lock.json, pnpm-lock.yaml, uv.lock,
requirements.txt, Cargo.lock, and go.mod (direct deps only).
Default mode is local preview (0 network calls). Pass --send to query GivAgent read-only MCP
for up to ${MAX_REMOTE_PAIRS} proven-public version pairs. Lockfiles without per-package public registry URLs
(pnpm-lock.yaml, requirements.txt, go.mod) are skipped by default unless you opt in with --public-registry
or --allow <pkg>. Private config (.npmrc, pnpm-workspace.yaml, pip.conf), registry/GOPRIVATE env vars,
workspaces, aliases, and unknown @scopes are always excluded locally.

Options:
  --lockfile <path>        Lockfile path or format hint (auto-detected from filename if omitted)
  --base <git-ref>         Base git ref/SHA (reads <ref>:<lockfile>)
  --head <git-ref>         Head git ref/SHA (reads <ref>:<lockfile>)
  --base-file <path>       Read base lockfile directly from disk
  --head-file <path>       Read head lockfile directly from disk
  --pair <from,to>         Review one exact pair: <eco>:<pkg>@<from>,<eco>:<pkg>@<to>
  --allow <pkg1,pkg2>      Explicit allowlist for custom @scoped packages or unproven lockfile entries
  --public-registry        Declare this repo uses only public registries (for pnpm-lock.yaml, requirements.txt, go.mod)
  --max <1..5>             Max public pairs to query sequentially (default ${MAX_REMOTE_PAIRS}, cap ${MAX_REMOTE_PAIRS})
  --send                   Send approved public version pairs to /mcp/readonly
  --summary-file <path>    Append compact Markdown summary to a file (e.g. GitHub Job Summary)
  --sarif-file <path>      Write SARIF 2.1.0 report for attention signals
  --fail-on-risk           Exit 2 when attention signals (new CVEs, raised runtime floor, gotchas) are found
  --endpoint <url>         Override read-only MCP endpoint (default ${DEFAULT_READONLY_ENDPOINT})
  --json                   Output structured JSON
  --help, -h               Show review help`);
}

export async function runReviewCli(argv, deps = {}) {
  let lockfilePath = null;
  let baseRef = null;
  let headRef = null;
  let baseFile = null;
  let headFile = null;
  let pairArg = null;
  let allowRaw = null;
  let publicRegistry = false;
  let maxPairs = MAX_REMOTE_PAIRS;
  let send = false;
  let jsonOut = false;
  let failOnRisk = false;
  let summaryFile = null;
  let sarifFile = null;
  let endpoint = DEFAULT_READONLY_ENDPOINT;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { printReviewHelp(); return 0; }
    if (a === "--send") { send = true; continue; }
    if (a === "--public-registry") { publicRegistry = true; continue; }
    if (a === "--json") { jsonOut = true; continue; }
    if (a === "--fail-on-risk") { failOnRisk = true; continue; }
    if (a === "--lockfile") { lockfilePath = argv[++i] ?? ""; continue; }
    if (a === "--base") { baseRef = argv[++i] ?? ""; continue; }
    if (a === "--head") { headRef = argv[++i] ?? ""; continue; }
    if (a === "--base-file") { baseFile = argv[++i] ?? ""; continue; }
    if (a === "--head-file") { headFile = argv[++i] ?? ""; continue; }
    if (a === "--pair") { pairArg = argv[++i] ?? ""; continue; }
    if (a === "--allow") { allowRaw = argv[++i] ?? ""; continue; }
    if (a === "--max") { maxPairs = Math.min(MAX_REMOTE_PAIRS, Math.max(1, Number(argv[++i]) || MAX_REMOTE_PAIRS)); continue; }
    if (a === "--summary-file") { summaryFile = argv[++i] ?? ""; continue; }
    if (a === "--sarif-file") { sarifFile = argv[++i] ?? ""; continue; }
    if (a === "--endpoint") { endpoint = argv[++i] ?? DEFAULT_READONLY_ENDPOINT; continue; }
    console.error(`Unknown review option: ${a}. Run "givagent-mcp review --help".`);
    return 1;
  }

  let outcome;
  try {
    outcome = await executeReviewWorkflow(
      {
        lockfilePath,
        baseRef,
        headRef,
        baseFile,
        headFile,
        pairArg,
        allowPackages: allowRaw ? allowRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
        publicRegistry,
        maxPairs,
        send,
        endpoint,
        sarifFile,
      },
      deps,
    );
  } catch (err) {
    console.error(`Review failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (summaryFile) {
    appendFileSync(summaryFile, `${outcome.markdown}\n\n`, "utf8");
  }

  if (jsonOut) {
    console.log(
      JSON.stringify(
        {
          mode: outcome.mode,
          coverageStatus: outcome.coverageStatus,
          coverage: outcome.coverage,
          diffSummary: outcome.diffSummary,
          selectedPairs: outcome.selectedPairs,
          remoteResults: outcome.remoteResults,
          riskCount: outcome.riskCount,
          failedLookups: outcome.failedLookups,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(outcome.markdown);
  }
  if (failOnRisk && outcome.riskCount > 0) return 2;
  if (failOnRisk && outcome.failedLookups > 0) return 1;
  return 0;
}
