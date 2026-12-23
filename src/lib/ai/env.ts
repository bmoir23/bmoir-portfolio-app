/**
 * Runtime bindings and secrets available to the Cloudflare Worker and
 * `PortfolioAgent` Durable Object.
 *
 * Core bindings (`AI`, `ASSETS`, `ANALYTICS_ENGINE`, `PortfolioAgent`) and
 * non-secret `vars` come from `Cloudflare.Env` (generated via `pnpm generate-types`).
 * Secret bindings configured via `wrangler secret put` / `.dev.vars` are added here.
 */
export interface PortfolioEnv extends Cloudflare.Env {
  // Neon Postgres (pooled connection string)
  NEON_DATABASE_URL?: string;
  DATABASE_URL?: string;

  // Optional AI Gateway / OpenRouter routing secrets
  AI_GATEWAY_ID?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;

  // n8n Webhook URLs + HMAC signing secret
  N8N_CONTACT_WEBHOOK_URL?: string;
  N8N_AGENT_RELAY_WEBHOOK_URL?: string;
  N8N_CHAT_QUESTIONS_WEBHOOK_URL?: string;
  N8N_MEETING_WEBHOOK_URL?: string;
  WEBHOOK_SIGNING_SECRET?: string;

  // Cal.com v2 scheduling secrets
  CALCOM_API_KEY?: string;
  CALCOM_EVENT_TYPE_ID?: string;

  // RAG reindexing + private Sanity token
  RAG_REINDEX_SECRET?: string;
  SANITY_API_TOKEN?: string;

  // Security / analytics secrets
  TURNSTILE_SECRET_KEY?: string;
  POSTHOG_API_KEY?: string;
}

export function getNeonUrl(env: Partial<PortfolioEnv>): string | undefined {
  return env.NEON_DATABASE_URL || env.DATABASE_URL || undefined;
}
