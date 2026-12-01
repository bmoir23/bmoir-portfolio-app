import type { PortfolioEnv } from "@/lib/ai/env";

const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

function getSigningSecret(env: Partial<PortfolioEnv>): string | undefined {
  return (
    env.WEBHOOK_SIGNING_SECRET?.trim() ||
    env.TURNSTILE_SECRET_KEY?.trim() ||
    undefined
  );
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Mint a short-lived HMAC-signed token bound to a chat `sessionId` after
 * Turnstile verification succeeds, so WebSocket reconnects don't fail on
 * single-use Turnstile tokens.
 */
export async function mintChatSessionToken(
  env: Partial<PortfolioEnv>,
  sessionId: string,
): Promise<string | null> {
  const secret = getSigningSecret(env);
  if (!secret) return null;
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const payload = `${sessionId}.${expiresAt}`;
  const sig = await hmacHex(secret, payload);
  return `${expiresAt}.${sig}`;
}

/**
 * Verify a chat session token presented on `/agents/portfolio-agent/<sessionId>?token=...`.
 * Returns `true` automatically when `TURNSTILE_SECRET_KEY` is unset (dev mode).
 */
export async function verifyChatSessionToken(
  env: Partial<PortfolioEnv>,
  sessionId: string,
  token: string | null,
): Promise<boolean> {
  if (!env.TURNSTILE_SECRET_KEY?.trim()) {
    return true;
  }
  const secret = getSigningSecret(env);
  if (!secret || !token) return false;

  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const expStr = token.slice(0, dot);
  const providedSig = token.slice(dot + 1);
  const expiresAt = Number(expStr);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) {
    return false;
  }

  const expectedSig = await hmacHex(secret, `${sessionId}.${expiresAt}`);
  return constantTimeEqual(providedSig, expectedSig);
}
