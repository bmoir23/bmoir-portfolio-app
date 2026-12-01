#!/usr/bin/env node
/**
 * Trigger the portfolio RAG reindex endpoint (`POST /api/rag/reindex`).
 *
 * Usage:
 *   RAG_REINDEX_SECRET=... BASE_URL=https://portfolio.brianmoir.dev pnpm rag:ingest
 *   RAG_REINDEX_SECRET=... BASE_URL=http://127.0.0.1:4321 pnpm rag:ingest -- --force
 */
const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:4321").replace(/\/$/, "");
const secret = process.env.RAG_REINDEX_SECRET;
const force = process.argv.includes("--force");

if (!secret) {
  console.error("Missing RAG_REINDEX_SECRET environment variable.");
  process.exit(1);
}

const target = `${baseUrl}/api/rag/reindex${force ? "?force=true" : ""}`;

const res = await fetch(target, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${secret}`,
    "Content-Type": "application/json",
  },
});

const text = await res.text();
let data;
try {
  data = JSON.parse(text);
} catch {
  data = { raw: text };
}

console.log(JSON.stringify({ status: res.status, ...data }, null, 2));
if (!res.ok) {
  process.exit(1);
}
