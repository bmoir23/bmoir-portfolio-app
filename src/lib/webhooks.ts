import type { PortfolioEnv } from "@/lib/ai/env";
import { getEnv } from "@/lib/runtime-env";

export type WebhookEventType =
  | "contact.submitted"
  | "agent.relay_message"
  | "agent.question_logged"
  | "agent.meeting_booked";

export type WebhookEnvelope<T = Record<string, unknown>> = {
  event: WebhookEventType;
  eventId: string;
  timestamp: string;
  source: string;
  data: T;
};

export type WebhookDeliveryResult = {
  sent: boolean;
  status?: number;
  error?: string;
};

type EnvLike = Partial<PortfolioEnv> | Record<string, unknown> | undefined;

function readSetting(env: EnvLike, key: string): string | undefined {
  const direct = env && typeof env === "object"
    ? (env as Record<string, unknown>)[key]
    : undefined;
  if (typeof direct === "string" && direct.trim().length > 0) {
    return direct.trim();
  }
  const fromRuntime = getEnv(env, key);
  return fromRuntime && fromRuntime.trim().length > 0
    ? fromRuntime.trim()
    : undefined;
}

function resolveWebhookUrl(
  env: EnvLike,
  event: WebhookEventType,
): string | undefined {
  switch (event) {
    case "contact.submitted":
      return readSetting(env, "N8N_CONTACT_WEBHOOK_URL");
    case "agent.relay_message":
      return (
        readSetting(env, "N8N_AGENT_RELAY_WEBHOOK_URL") ??
        readSetting(env, "N8N_CONTACT_WEBHOOK_URL")
      );
    case "agent.question_logged":
      return readSetting(env, "N8N_CHAT_QUESTIONS_WEBHOOK_URL");
    case "agent.meeting_booked":
      return (
        readSetting(env, "N8N_MEETING_WEBHOOK_URL") ??
        readSetting(env, "N8N_CONTACT_WEBHOOK_URL")
      );
  }
}

async function signPayload(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

/**
 * Emit a structured, optionally HMAC-SHA256-signed webhook event to n8n.
 *
 * Headers sent:
 * - `Content-Type: application/json`
 * - `X-Webhook-Event: <event>`
 * - `X-Webhook-Id: <eventId>`
 * - `X-Webhook-Timestamp: <iso>`
 * - `X-Webhook-Signature: sha256=<hex>` (when `WEBHOOK_SIGNING_SECRET` is set)
 */
export async function emitWebhook<T extends Record<string, unknown>>(
  env: EnvLike,
  event: WebhookEventType,
  source: string,
  data: T,
  options?: { timeoutMs?: number },
): Promise<WebhookDeliveryResult> {
  const url = resolveWebhookUrl(env, event);
  if (!url) {
    return { sent: false };
  }

  const envelope: WebhookEnvelope<T> = {
    event,
    eventId: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    source,
    data,
  };

  const body = JSON.stringify(envelope);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Webhook-Event": envelope.event,
    "X-Webhook-Id": envelope.eventId,
    "X-Webhook-Timestamp": envelope.timestamp,
  };

  const secret = readSetting(env, "WEBHOOK_SIGNING_SECRET");
  if (secret) {
    headers["X-Webhook-Signature"] = await signPayload(secret, body);
  }

  // Retry once on network errors, 429 and 5xx. The same `eventId` is sent on
  // every attempt so n8n can deduplicate deliveries.
  let last: WebhookDeliveryResult = { sent: false };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 400));
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      options?.timeoutMs ?? 8000,
    );
    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });
      if (res.ok) return { sent: true, status: res.status };
      last = {
        sent: false,
        status: res.status,
        error: `Webhook responded ${res.status}`,
      };
      if (res.status < 500 && res.status !== 429) return last;
    } catch (err) {
      last = {
        sent: false,
        error: err instanceof Error ? err.message : "Webhook delivery failed",
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }
  return last;
}

export function isAnyContactWebhookConfigured(env: EnvLike): boolean {
  return Boolean(readSetting(env, "N8N_CONTACT_WEBHOOK_URL"));
}
