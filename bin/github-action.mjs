// Zero-dependency Node 24 GitHub Action entrypoint for uses: seankwon816/givagent-mcp@v5.
// Auto-detects changed lockfiles (package-lock.json, pnpm-lock.yaml, uv.lock, requirements.txt,
// Cargo.lock, go.mod), fetches missing shallow commits when needed, queries /mcp/readonly only
// for approved public upgrades (0 calls on clean PRs), writes GitHub Job Summary, optional
// SARIF 2.1.0, and optional single sticky PR comment.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_READONLY_ENDPOINT,
  executeReviewWorkflow,
  MAX_REMOTE_PAIRS,
  SUPPORTED_LOCKFILE_FILES,
} from "./lockfile-review.mjs";

const STICKY_MARKER = "<!-- givagent-pr-dependency-review -->";
const SAFE_GIT_REF_RE = /^[a-zA-Z0-9._/~^-]{1,120}$/;

function envInput(name, fallback = "") {
  const key = `INPUT_${name.toUpperCase()}`;
  const val = process.env[key];
  return typeof val === "string" && val.trim() ? val.trim() : fallback;
}

function isTruthy(val) {
  return String(val ?? "").trim().toLowerCase() === "true";
}

function readPullRequestContext() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !existsSync(eventPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(eventPath, "utf8"));
    const pr = parsed?.pull_request;
    if (!pr) return null;
    return {
      number: typeof pr.number === "number" ? pr.number : null,
      baseSha: typeof pr.base?.sha === "string" ? pr.base.sha : null,
      headSha: typeof pr.head?.sha === "string" ? pr.head.sha : null,
      repoFullName: typeof parsed?.repository?.full_name === "string" ? parsed.repository.full_name : process.env.GITHUB_REPOSITORY ?? null,
    };
  } catch {
    return null;
  }
}

export function ensureGitRefAvailable(ref, execFn = execFileSync) {
  if (!ref || !SAFE_GIT_REF_RE.test(ref) || ref.startsWith("-")) return false;
  try {
    execFn("git", ["cat-file", "-e", `${ref}^{commit}`], { stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    // Shallow clone (actions/checkout default fetch-depth: 1) may miss base/head SHA.
  }
  const fetchTarget = ref.startsWith("origin/") ? ref.slice("origin/".length) : ref;
  if (!fetchTarget || fetchTarget.startsWith("-") || fetchTarget.includes("~") || fetchTarget.includes("^")) {
    return false;
  }
  try {
    execFn("git", ["fetch", "--no-tags", "--depth=1", "origin", fetchTarget], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    execFn("git", ["cat-file", "-e", `${ref}^{commit}`], { stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

function detectChangedLockfile(baseRef, headRef, execFn = execFileSync) {
  let diffFailed = false;
  let diffError = null;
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
    const pickFrom = (list) => {
      for (const supported of SUPPORTED_LOCKFILE_FILES) {
        if (list.includes(supported)) return supported;
      }
      for (const file of list) {
        const base = file.split("/").pop();
        if (base && SUPPORTED_LOCKFILE_FILES.includes(base)) return file;
      }
      return null;
    };
    const picked = pickFrom(activeFiles) ?? pickFrom(deletedFiles);
    return { lockfilePath: picked, diffFailed: false, diffError: null };
  } catch (err) {
    diffFailed = true;
    diffError = err instanceof Error ? err.message : String(err);
  }
  return { lockfilePath: null, diffFailed, diffError };
}

async function upsertStickyPrComment({ token, repoFullName, prNumber, markdown, fetchFn = fetch }) {
  if (!token || !repoFullName || !prNumber) return { posted: false, reason: "missing_pr_context" };
  const apiBase = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "givagent-mcp-action/5.4.9",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const body = `${STICKY_MARKER}\n${markdown}`;
  try {
    const listRes = await fetchFn(`${apiBase}/repos/${repoFullName}/issues/${prNumber}/comments?per_page=50`, { headers });
    if (listRes.status === 403) return { posted: false, reason: "fork_or_readonly_403" };
    if (!listRes.ok) return { posted: false, reason: `list_http_${listRes.status}` };
    const comments = await listRes.json();
    const existing = Array.isArray(comments)
      ? comments.find((c) => typeof c?.body === "string" && c.body.includes(STICKY_MARKER))
      : null;

    const targetUrl = existing
      ? `${apiBase}/repos/${repoFullName}/issues/comments/${existing.id}`
      : `${apiBase}/repos/${repoFullName}/issues/${prNumber}/comments`;
    const method = existing ? "PATCH" : "POST";
    const writeRes = await fetchFn(targetUrl, {
      method,
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ body }),
    });
    if (writeRes.status === 403) return { posted: false, reason: "fork_or_readonly_403" };
    return { posted: writeRes.ok, reason: writeRes.ok ? (existing ? "updated" : "created") : `write_http_${writeRes.status}` };
  } catch (err) {
    return { posted: false, reason: err instanceof Error ? err.message : "comment_error" };
  }
}

function writeGithubOutputs(outputs) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${String(v)}`);
  appendFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
}

function appendStepSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(summaryPath, `${markdown}\n\n`, "utf8");
  }
}

export async function runGithubAction(deps = {}) {
  const execFn = deps.execFn ?? execFileSync;
  const prCtx = readPullRequestContext();
  const baseRef = envInput("base_ref", prCtx?.baseSha || (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "HEAD~1"));
  const headRef = envInput("head_ref", prCtx?.headSha || "HEAD");

  // Ensure both refs exist locally when actions/checkout ran with default fetch-depth: 1
  ensureGitRefAvailable(baseRef, execFn);
  ensureGitRefAvailable(headRef, execFn);

  const explicitLockfile = envInput("lockfile", "");
  const detected = explicitLockfile ? { lockfilePath: explicitLockfile, diffFailed: false, diffError: null } : detectChangedLockfile(baseRef, headRef, execFn);
  const lockfilePath = detected.lockfilePath;
  const allowRaw = envInput("allow_packages", "");
  const publicRegistry = isTruthy(envInput("public_registry", "false"));
  const maxPairs = Math.min(MAX_REMOTE_PAIRS, Math.max(1, Number(envInput("max_pairs", String(MAX_REMOTE_PAIRS))) || MAX_REMOTE_PAIRS));
  const postPrComment = isTruthy(envInput("post_pr_comment", "false"));
  const commentOnClean = isTruthy(envInput("comment_on_clean", "false"));
  const softWarn = !envInput("soft_warn") || isTruthy(envInput("soft_warn", "true"));
  const failOnRisk = isTruthy(envInput("fail_on_risk", "false"));
  const sarifFile = envInput("sarif_file", "");
  const endpoint = envInput("endpoint", DEFAULT_READONLY_ENDPOINT);
  const token = envInput("github_token", process.env.GITHUB_TOKEN || "");

  if (detected.diffFailed) {
    const msg = `Could not diff ${baseRef}..${headRef} to detect changed lockfiles: ${detected.diffError ?? "git diff failed"}`;
    const notice = [
      "## GivAgent PR Dependency Review (Review could not run)",
      "",
      `Warning: ${msg}`,
      "",
      "If your workflow uses a shallow checkout and origin cannot be fetched, pass `fetch-depth: 0` to `actions/checkout@v4`.",
    ].join("\n");
    appendStepSummary(notice);
    console.warn(`GivAgent PR Review could not run: ${msg}`);
    writeGithubOutputs({ upgraded_count: 0, risk_count: 0, failed_lookups: 0, review_status: "error" });
    if (failOnRisk || !softWarn) return 1;
    return 0;
  }

  if (!lockfilePath) {
    console.log("GivAgent PR Review: no supported lockfile changed. 0 network calls made.");
    writeGithubOutputs({ upgraded_count: 0, risk_count: 0, failed_lookups: 0, review_status: "clean" });
    return 0;
  }

  try {
    const outcome = await executeReviewWorkflow(
      {
        baseRef,
        headRef,
        lockfilePath,
        allowPackages: allowRaw ? allowRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
        publicRegistry,
        maxPairs,
        send: true,
        endpoint,
        sarifFile: sarifFile || null,
        surfaceHeader: "ci-github-action",
      },
      deps,
    );

    appendStepSummary(outcome.markdown);
    console.log(outcome.markdown);
    writeGithubOutputs({
      upgraded_count: outcome.selectedPairs.length,
      risk_count: outcome.riskCount,
      failed_lookups: outcome.failedLookups,
      review_status: outcome.failedLookups > 0 ? "incomplete" : "ok",
    });

    if (postPrComment && prCtx?.number && prCtx?.repoFullName && (outcome.riskCount > 0 || commentOnClean)) {
      const commentRes = await upsertStickyPrComment({
        token,
        repoFullName: prCtx.repoFullName,
        prNumber: prCtx.number,
        markdown: outcome.markdown,
        fetchFn: deps.fetchFn,
      });
      console.log(`GivAgent PR comment: ${commentRes.reason}`);
    }

    if (failOnRisk && outcome.riskCount > 0) return 2;
    if (failOnRisk && outcome.failedLookups > 0) {
      console.warn(`GivAgent PR Review failed ${outcome.failedLookups} lookup(s) with fail_on_risk=true.`);
      return 1;
    }
    if (!softWarn && (outcome.upstreamErrors > 0 || outcome.failedLookups > 0)) return 1;
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const notice = [
      "## GivAgent PR Dependency Review (Review could not run)",
      "",
      `Warning: ${msg}`,
      "",
      "If your workflow uses a shallow checkout and origin cannot be fetched, pass `fetch-depth: 0` to `actions/checkout@v4`.",
    ].join("\n");
    appendStepSummary(notice);
    console.warn(`GivAgent PR Review could not run: ${msg}`);
    writeGithubOutputs({ upgraded_count: 0, risk_count: 0, failed_lookups: 0, review_status: "error" });
    if (failOnRisk || !softWarn) return 1;
    return 0;
  }
}

// Run when invoked directly by GitHub Actions Node 20 runner (safe for spaces and symlinks)
function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}

if (isDirectEntrypoint()) {
  process.exit(await runGithubAction());
}
