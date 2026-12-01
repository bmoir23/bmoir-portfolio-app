import type { APIRoute } from "astro";
import { env as cloudflareEnv } from "cloudflare:workers";
import type { PortfolioEnv } from "@/lib/ai/env";
import { getEnv } from "@/lib/runtime-env";
import { ingestAllKnowledge, ReindexInProgressError } from "@/lib/rag/ingest";

export const prerender = false;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Re-index portfolio RAG chunks into Neon pgvector.
 *
 * Protected by `RAG_REINDEX_SECRET` via `Authorization: Bearer <secret>` or
 * `x-rag-secret: <secret>` (also compatible with Sanity publish webhooks).
 */
export const POST: APIRoute = async ({ request, locals }) => {
  const expectedSecret = getEnv(locals, "RAG_REINDEX_SECRET");
  if (!expectedSecret) {
    return json(
      { ok: false, error: "RAG_REINDEX_SECRET is not configured on the server." },
      503,
    );
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const headerSecret = request.headers.get("x-rag-secret")?.trim() ?? "";
  const supplied = bearer || headerSecret;

  if (!supplied || !timingSafeEqual(supplied, expectedSecret)) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  const url = new URL(request.url);
  const force = url.searchParams.get("force") === "true";

  try {
    const summary = await ingestAllKnowledge(
      cloudflareEnv as unknown as PortfolioEnv,
      { force },
    );
    return json({ ok: true, ...summary }, 200);
  } catch (err) {
    if (err instanceof ReindexInProgressError) {
      return json({ ok: false, error: err.message }, 409);
    }
    return json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "RAG reindex failed",
      },
      500,
    );
  }
};
