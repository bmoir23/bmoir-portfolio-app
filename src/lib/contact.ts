import { neon } from "@neondatabase/serverless";
import { getEnv } from "@/lib/runtime-env";
import { emitWebhook, isAnyContactWebhookConfigured } from "@/lib/webhooks";

/**
 * Contact submission handling.
 *
 * Flow (all steps are optional and controlled by env vars):
 *   1. Insert the message directly into Neon Postgres
 *      (`NEON_DATABASE_URL` or `DATABASE_URL`).
 *   2. Emit a signed `contact.submitted` webhook to n8n
 *      (`N8N_CONTACT_WEBHOOK_URL`) including the Neon `recordId` so n8n can
 *      sync to Notion and alert you via Email/Slack/Discord/SMS.
 *
 * See CONTACT.md and CHATBOT.md for the table schema and webhook blueprints.
 */

export type ContactPayload = {
  name: string;
  email: string;
  subject?: string;
  message: string;
  turnstileToken?: string;
};

export type ContactResult = {
  ok: boolean;
  stored: boolean;
  forwarded: boolean;
  recordId?: number;
  error?: string;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Verify a Cloudflare Turnstile token server-side.
 *
 * Posts the token (plus the visitor's IP for the audit log) to Cloudflare's
 * siteverify endpoint. Returns `{ ok: true }` when:
 *   - no `TURNSTILE_SECRET_KEY` is configured (dev mode — verification skipped), or
 *   - Cloudflare reports `success: true`.
 *
 * Returns `{ ok: false, error }` when:
 *   - a secret key IS configured but no token was supplied, or
 *   - Cloudflare rejects the token.
 */
export async function verifyTurnstile(
  locals: Locals,
  token: string | undefined,
  remoteip?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const secret = getEnv(locals, "TURNSTILE_SECRET_KEY");
  if (!secret) {
    // Dev mode: no secret configured → skip verification.
    return { ok: true };
  }
  if (!token) {
    return { ok: false, error: "Please complete the security check." };
  }

  try {
    const params = new URLSearchParams();
    params.set("secret", secret);
    params.set("response", token);
    if (remoteip) params.set("remoteip", remoteip);

    const res = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      },
    );
    const data = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      "error-codes"?: string[];
    };
    if (!data.success) {
      const codes = data["error-codes"]?.length
        ? ` (${data["error-codes"].join(", ")})`
        : "";
      return {
        ok: false,
        error: `Security check failed${codes}. Please try again.`,
      };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      error: "Could not verify security check. Please try again.",
    };
  }
}

export function validateContact(input: unknown):
  | { ok: true; data: ContactPayload }
  | { ok: false; error: string } {
  if (typeof input !== "object" || input === null) {
    return { ok: false, error: "Invalid request body." };
  }
  const body = input as Record<string, unknown>;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim() : "";
  const subject =
    typeof body.subject === "string" ? body.subject.trim() : undefined;
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const turnstileToken =
    typeof body.turnstileToken === "string"
      ? body.turnstileToken.trim()
      : undefined;

  if (name.length < 1 || name.length > 200) {
    return { ok: false, error: "Please enter your name." };
  }
  if (!EMAIL_RE.test(email) || email.length > 320) {
    return { ok: false, error: "Please enter a valid email address." };
  }
  if (message.length < 1 || message.length > 5000) {
    return { ok: false, error: "Please enter a message (up to 5000 chars)." };
  }
  if (subject && subject.length > 300) {
    return { ok: false, error: "Subject is too long." };
  }

  return {
    ok: true,
    data: { name, email, subject, message, turnstileToken },
  };
}

type Locals = unknown;

async function storeInNeon(
  locals: Locals,
  data: ContactPayload,
  meta: { ip?: string; userAgent?: string },
): Promise<{ stored: boolean; recordId?: number }> {
  const connectionString =
    getEnv(locals, "NEON_DATABASE_URL") ?? getEnv(locals, "DATABASE_URL");
  if (!connectionString) return { stored: false };

  const sql = neon(connectionString);
  const rows = (await sql`
    INSERT INTO contact_messages (name, email, subject, message, source, ip, user_agent)
    VALUES (
      ${data.name},
      ${data.email},
      ${data.subject ?? null},
      ${data.message},
      ${"portfolio"},
      ${meta.ip ?? null},
      ${meta.userAgent ?? null}
    )
    RETURNING id
  `) as Array<{ id: number }>;

  return { stored: true, recordId: rows[0]?.id };
}

export async function handleContact(
  locals: Locals,
  data: ContactPayload,
  meta: { ip?: string; userAgent?: string },
): Promise<ContactResult> {
  let stored = false;
  let recordId: number | undefined;
  let forwarded = false;
  const errors: string[] = [];

  try {
    const res = await storeInNeon(locals, data, meta);
    stored = res.stored;
    recordId = res.recordId;
  } catch (e) {
    errors.push(`Neon: ${e instanceof Error ? e.message : "insert failed"}`);
  }

  const webhook = await emitWebhook(
    locals as Record<string, unknown>,
    "contact.submitted",
    "portfolio",
    {
      recordId: recordId ?? null,
      name: data.name,
      email: data.email,
      subject: data.subject ?? null,
      message: data.message,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    },
  );
  forwarded = webhook.sent;
  if (!webhook.sent && webhook.error) {
    errors.push(`n8n: ${webhook.error}`);
  }

  // Success if at least one sink accepted the message.
  if (stored || forwarded) {
    return { ok: true, stored, forwarded, recordId };
  }

  // Nothing configured at all.
  if (errors.length === 0) {
    return {
      ok: false,
      stored,
      forwarded,
      error:
        "No contact backend is configured yet. Set NEON_DATABASE_URL or N8N_CONTACT_WEBHOOK_URL.",
    };
  }

  return { ok: false, stored, forwarded, error: errors.join("; ") };
}

export function isContactConfigured(locals: Locals): boolean {
  return Boolean(
    getEnv(locals, "NEON_DATABASE_URL") ??
      getEnv(locals, "DATABASE_URL") ??
      isAnyContactWebhookConfigured(locals as Record<string, unknown>),
  );
}
