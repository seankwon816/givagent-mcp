// Curated static allowlist of canonical public open-source npm scopes.
// Packages under these scopes are default-eligible ONLY when their lockfile resolved URL
// points to the public registry (https://registry.npmjs.org/). Unknown or private scopes
// (e.g. @acme/*, @company/*) remain strictly blocked unless explicitly approved via --allow.

export const VERIFIED_PUBLIC_NPM_SCOPES = new Set([
  "@actions",
  "@ai-sdk",
  "@angular",
  "@anthropic-ai",
  "@apollo",
  "@astrojs",
  "@aws-sdk",
  "@babel",
  "@biomejs",
  "@chakra-ui",
  "@clerk",
  "@cloudflare",
  "@drizzle-team",
  "@emotion",
  "@eslint",
  "@google",
  "@google-cloud",
  "@graphql-tools",
  "@hapi",
  "@hono",
  "@hookform",
  "@langchain",
  "@mantine",
  "@modelcontextprotocol",
  "@mui",
  "@nestjs",
  "@nuxt",
  "@octokit",
  "@openai",
  "@opentelemetry",
  "@playwright",
  "@prisma",
  "@radix-ui",
  "@reduxjs",
  "@remix-run",
  "@sentry",
  "@storybook",
  "@stripe",
  "@supabase",
  "@sveltejs",
  "@tailwindcss",
  "@tanstack",
  "@testing-library",
  "@trpc",
  "@types",
  "@typescript-eslint",
  "@vercel",
  "@vitejs",
  "@vue",
]);

export function isVerifiedPublicNpmScope(pkgName) {
  if (typeof pkgName !== "string" || !pkgName.startsWith("@")) return false;
  const slash = pkgName.indexOf("/");
  if (slash <= 1) return false;
  const scope = pkgName.slice(0, slash).toLowerCase();
  return VERIFIED_PUBLIC_NPM_SCOPES.has(scope);
}

// Canonical public Go module domains and well-known open-source GitHub orgs.
// Note: go.mod does not prove proxy.golang.org origin and any GitHub org can host
// private repos, so go.mod entries are treated as unproven by default until the user
// opts in with --allow <module> or --public-registry (public_registry: true).
export const VERIFIED_PUBLIC_GO_DOMAINS = [
  "golang.org/x/",
  "google.golang.org/",
  "gopkg.in/",
  "go.uber.org/",
  "go.opentelemetry.io/",
  "go.etcd.io/",
  "k8s.io/",
  "sigs.k8s.io/",
  "cloud.google.com/go",
  "gorm.io/",
  "entgo.io/",
  "gonum.org/",
  "cel.dev/",
];

export const VERIFIED_PUBLIC_GO_GITHUB_ORGS = new Set([
  "99designs",
  "a-h",
  "anthropics",
  "aws",
  "azure",
  "cenkalti",
  "cespare",
  "charmbracelet",
  "clickhouse",
  "cloudflare",
  "confluentinc",
  "containerd",
  "datadog",
  "docker",
  "elastic",
  "fatih",
  "fsnotify",
  "getsentry",
  "gin-gonic",
  "go-chi",
  "go-kit",
  "go-logr",
  "go-playground",
  "go-redis",
  "go-sql-driver",
  "go-yaml",
  "gofiber",
  "golang",
  "golang-jwt",
  "golang-migrate",
  "google",
  "googleapis",
  "gorilla",
  "graphql-go",
  "grpc-ecosystem",
  "hashicorp",
  "ibm",
  "jackc",
  "joho",
  "klauspost",
  "labstack",
  "lib",
  "mattn",
  "minio",
  "mitchellh",
  "modelcontextprotocol",
  "natefinch",
  "nats-io",
  "openai",
  "opencontainers",
  "pelletier",
  "pkg",
  "pressly",
  "prometheus",
  "redis",
  "rs",
  "samber",
  "segmentio",
  "shopify",
  "shopspring",
  "sirupsen",
  "sony",
  "sourcegraph",
  "spf13",
  "sqlc-dev",
  "stretchr",
  "stripe",
  "templ-go",
  "testcontainers",
  "tidwall",
  "twmb",
  "uber-go",
  "uptrace",
  "urfave",
  "valyala",
  "vektah",
]);

export function isVerifiedPublicGoModule(modPath) {
  if (typeof modPath !== "string" || !modPath.trim()) return false;
  const lower = modPath.trim().toLowerCase();
  for (const prefix of VERIFIED_PUBLIC_GO_DOMAINS) {
    if (lower === prefix || lower.startsWith(prefix)) return true;
  }
  if (lower.startsWith("github.com/")) {
    const parts = lower.split("/");
    if (parts.length >= 3 && VERIFIED_PUBLIC_GO_GITHUB_ORGS.has(parts[1])) {
      return true;
    }
  }
  return false;
}
