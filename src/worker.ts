import { handle } from "@astrojs/cloudflare/handler";
import { routeAgentRequest } from "agents";
import { PortfolioAgent } from "@/agents/portfolio-agent";
import type { PortfolioEnv } from "@/lib/ai/env";
import { verifyChatSessionToken } from "@/lib/chat-auth";

export { PortfolioAgent };

// In-isolate sliding-window limiter for `/agents/*` handshakes. Per-turn and
// per-tool limits live in `PortfolioAgent` (Durable Object storage).
const RATE_WINDOW_MS = 60_000;
const MAX_CONNECTS_PER_MINUTE = 30;
const MAX_TRACKED_IPS = 2000;
const ipBuckets = new Map<string, { count: number; resetAt: number }>();

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const current = ipBuckets.get(ip);
  if (!current || current.resetAt <= now) {
    ipBuckets.delete(ip);
    // Map iterates in insertion order, so the first key is the oldest bucket.
    // Evicting it keeps memory bounded without scanning the whole map.
    if (ipBuckets.size >= MAX_TRACKED_IPS) {
      const oldest = ipBuckets.keys().next().value;
      if (oldest !== undefined) ipBuckets.delete(oldest);
    }
    ipBuckets.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  current.count += 1;
  return current.count > MAX_CONNECTS_PER_MINUTE;
}

export default {
  async fetch(
    request: Request,
    env: PortfolioEnv,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    // Intercept Cloudflare Agents SDK routes (`/agents/portfolio-agent/<sessionId>`).
    if (url.pathname.startsWith("/agents/")) {
      const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
      if (isRateLimited(ip)) {
        return new Response(
          JSON.stringify({ ok: false, error: "Too many chat requests. Please wait a moment." }),
          {
            status: 429,
            headers: { "Content-Type": "application/json", "Retry-After": "60" },
          },
        );
      }

      // Extract `<sessionId>` from `/agents/<agent>/<sessionId>(/...)`
      const segments = url.pathname.split("/").filter(Boolean);
      const sessionId = segments[2] ?? "";
      const token = url.searchParams.get("token");

      const allowed = await verifyChatSessionToken(env, sessionId, token);
      if (!allowed) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: "Chat session verification required. Complete the security check and retry.",
          }),
          {
            status: 403,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      const agentResponse = await routeAgentRequest(request, env);
      if (agentResponse) {
        return agentResponse;
      }
    }

    // All normal Astro pages and `/api/*` endpoints.
    return handle(request, env as any, ctx);
  },
} satisfies ExportedHandler<PortfolioEnv>;
