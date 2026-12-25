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
