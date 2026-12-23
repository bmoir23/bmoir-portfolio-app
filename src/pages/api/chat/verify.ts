import type { APIRoute } from "astro";
import { env as cloudflareEnv } from "cloudflare:workers";
import type { PortfolioEnv } from "@/lib/ai/env";
import { verifyTurnstile } from "@/lib/contact";
import { mintChatSessionToken } from "@/lib/chat-auth";
import { getEnv } from "@/lib/runtime-env";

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

/**
 * Verify a one-time Cloudflare Turnstile token and mint a short-lived signed
 * chat session token for WebSocket connections to `PortfolioAgent`.
 */
export const POST: APIRoute = async ({ request, locals, clientAddress }) => {
  let body: { sessionId?: string; turnstileToken?: string };
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return json({ ok: false, error: "Invalid JSON body." }, 400);
    }
    body = parsed as { sessionId?: string; turnstileToken?: string };
  } catch {
    return json({ ok: false, error: "Invalid JSON body." }, 400);
  }

  const sessionId =
    typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  if (!sessionId || sessionId.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
    return json({ ok: false, error: "Invalid sessionId." }, 400);
  }

  const turnstileRequired = Boolean(getEnv(locals, "TURNSTILE_SECRET_KEY"));
  if (!turnstileRequired) {
    return json({ ok: true, turnstileRequired: false, token: null }, 200);
  }

  if (!body.turnstileToken) {
    return json(
      { ok: false, turnstileRequired: true, error: "Security check required." },
      401,
    );
  }

  let ip: string | undefined;
  try {
    ip = request.headers.get("cf-connecting-ip") ?? clientAddress ?? undefined;
  } catch {
    ip = undefined;
  }

  const verified = await verifyTurnstile(locals, body.turnstileToken, ip);
  if (!verified.ok) {
    return json({ ok: false, error: verified.error }, 400);
  }

  const token = await mintChatSessionToken(
    cloudflareEnv as unknown as PortfolioEnv,
    sessionId,
  );
  return json({ ok: true, turnstileRequired: true, token }, 200);
};
