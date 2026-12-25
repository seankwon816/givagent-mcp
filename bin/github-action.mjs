// Zero-dependency Node 20 GitHub Action entrypoint for uses: seankwon816/givagent-mcp@v5.
// Auto-detects changed lockfiles (package-lock.json, pnpm-lock.yaml, uv.lock, requirements.txt,
// Cargo.lock, go.mod), queries /mcp/readonly only for approved public upgrades (0 calls on clean PRs),
// writes GitHub Job Summary, optional SARIF 2.1.0, and optional single sticky PR comment.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import {
  DEFAULT_READONLY_ENDPOINT,
  executeReviewWorkflow,
  MAX_REMOTE_PAIRS,
  SUPPORTED_LOCKFILE_FILES,
} from "./lockfile-review.mjs";

const STICKY_MARKER = "<!-- givagent-pr-dependency-review -->";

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

function detectChangedLockfile(baseRef, headRef) {
  try {
    const out = execFileSync("git", ["diff", "--name-only", baseRef, headRef], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const changed = out.split("\n").map((s) => s.trim()).filter(Boolean);
    for (const supported of SUPPORTED_LOCKFILE_FILES) {
      if (changed.includes(supported)) return supported;
    }
    for (const file of changed) {
      const base = file.split("/").pop();
      if (base && SUPPORTED_LOCKFILE_FILES.includes(base)) return file;
    }
  } catch {
    // Fall back to existing file on disk
  }
  for (const supported of SUPPORTED_LOCKFILE_FILES) {
    if (existsSync(supported)) return supported;
  }
  return null;
}

async function upsertStickyPrComment({ token, repoFullName, prNumber, markdown, fetchFn = fetch }) {
  if (!token || !repoFullName || !prNumber) return { posted: false, reason: "missing_pr_context" };
  const apiBase = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "givagent-mcp-action/5.4.0",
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

export async function runGithubAction(deps = {}) {
  const prCtx = readPullRequestContext();
  const baseRef = envInput("base_ref", prCtx?.baseSha || (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "HEAD~1"));
  const headRef = envInput("head_ref", prCtx?.headSha || "HEAD");
  const explicitLockfile = envInput("lockfile", "");
  const lockfilePath = explicitLockfile || detectChangedLockfile(baseRef, headRef);
  const allowRaw = envInput("allow_packages", "");
  const maxPairs = Math.min(MAX_REMOTE_PAIRS, Math.max(1, Number(envInput("max_pairs", String(MAX_REMOTE_PAIRS))) || MAX_REMOTE_PAIRS));
  const postPrComment = isTruthy(envInput("post_pr_comment", "false"));
  const commentOnClean = isTruthy(envInput("comment_on_clean", "false"));
  const softWarn = !envInput("soft_warn") || isTruthy(envInput("soft_warn", "true"));
  const failOnRisk = isTruthy(envInput("fail_on_risk", "false"));
  const sarifFile = envInput("sarif_file", "");
  const endpoint = envInput("endpoint", DEFAULT_READONLY_ENDPOINT);
  const token = envInput("github_token", process.env.GITHUB_TOKEN || "");

  if (!lockfilePath) {
    console.log("GivAgent PR Review: no supported lockfile changed. 0 network calls made.");
    writeGithubOutputs({ upgraded_count: 0, risk_count: 0 });
    return 0;
  }

  try {
    const outcome = await executeReviewWorkflow(
      {
        baseRef,
        headRef,
        lockfilePath,
        allowPackages: allowRaw ? allowRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
        maxPairs,
        send: true,
        endpoint,
        sarifFile: sarifFile || null,
      },
      deps,
    );

    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath) {
      appendFileSync(summaryPath, `${outcome.markdown}\n\n`, "utf8");
    }
    console.log(outcome.markdown);
    writeGithubOutputs({
      upgraded_count: outcome.selectedPairs.length,
      risk_count: outcome.riskCount,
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
    if (!softWarn && outcome.upstreamErrors > 0) return 1;
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`GivAgent PR Review soft-warn: ${msg}`);
    writeGithubOutputs({ upgraded_count: 0, risk_count: 0 });
    return softWarn ? 0 : 1;
  }
}

// Run when invoked directly by GitHub Actions Node 20 runner
if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(await runGithubAction());
}
