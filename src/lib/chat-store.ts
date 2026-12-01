import { neon } from "@neondatabase/serverless";
import type { PortfolioEnv } from "@/lib/ai/env";
import { getNeonUrl } from "@/lib/ai/env";
import { emitWebhook } from "@/lib/webhooks";

export type ChatQuestionLogEntry = {
  sessionId: string;
  question: string;
  answerPreview: string;
  topSimilarity: number | null;
  matchedSources: Array<{ title: string; url: string | null; similarity: number }>;
  hadLowConfidence: boolean;
  toolCalls: string[];
};

export type RelayMessageInput = {
  sessionId: string;
  name: string;
  email: string;
  subject?: string;
  message: string;
  urgency?: "low" | "normal" | "high";
};

export type RelayMessageResult = {
  ok: boolean;
  stored: boolean;
  notified: boolean;
  recordId?: number;
  error?: string;
};

/**
 * Persist a visitor's chatbot question to Neon `chat_questions` and optionally
 * emit an `agent.question_logged` webhook to n8n.
 */
export async function logChatQuestion(
  env: PortfolioEnv,
  entry: ChatQuestionLogEntry,
): Promise<void> {
  const neonUrl = getNeonUrl(env);
  let recordId: number | undefined;

  if (neonUrl) {
    try {
      const sql = neon(neonUrl);
      const rows = (await sql`
        INSERT INTO chat_questions (
          session_id,
          question,
          answer_preview,
          top_similarity,
          matched_sources,
          had_low_confidence,
          tool_calls
        )
        VALUES (
          ${entry.sessionId},
          ${entry.question.slice(0, 2000)},
          ${entry.answerPreview.slice(0, 1000)},
          ${entry.topSimilarity},
          ${JSON.stringify(entry.matchedSources)}::jsonb,
          ${entry.hadLowConfidence},
          ${JSON.stringify(entry.toolCalls)}::jsonb
        )
        RETURNING id
      `) as Array<{ id: number }>;
      recordId = rows[0]?.id;
    } catch (err) {
      console.error("Failed to insert chat_questions row:", err);
    }
  }

  const logAll = env.N8N_LOG_ALL_QUESTIONS?.trim().toLowerCase() !== "false";
  if (logAll || entry.hadLowConfidence) {
    await emitWebhook(env, "agent.question_logged", "chatbot", {
      recordId: recordId ?? null,
      sessionId: entry.sessionId,
      question: entry.question,
      answerPreview: entry.answerPreview.slice(0, 500),
      topSimilarity: entry.topSimilarity,
      hadLowConfidence: entry.hadLowConfidence,
      matchedSources: entry.matchedSources,
      toolCalls: entry.toolCalls,
    });
  }
}

/**
 * Store a visitor-relayed message in Neon `contact_messages` (with
 * `source = 'chatbot_relay'`) and dispatch a signed `agent.relay_message`
 * webhook to n8n so Brian is alerted immediately.
 */
export async function storeAgentRelayMessage(
  env: PortfolioEnv,
  input: RelayMessageInput,
): Promise<RelayMessageResult> {
  const neonUrl = getNeonUrl(env);
  let stored = false;
  let recordId: number | undefined;
  const errors: string[] = [];

  const subjectPrefix =
    input.urgency === "high" ? "[Urgent via Chatbot] " : "[Via Chatbot] ";
  const fullSubject = `${subjectPrefix}${input.subject?.trim() || "Visitor message"}`.slice(
    0,
    300,
  );

  if (neonUrl) {
    try {
      const sql = neon(neonUrl);
      const rows = (await sql`
        INSERT INTO contact_messages (name, email, subject, message, source)
        VALUES (
          ${input.name.trim().slice(0, 200)},
          ${input.email.trim().slice(0, 320)},
          ${fullSubject},
          ${input.message.trim().slice(0, 5000)},
          ${"chatbot_relay"}
        )
        RETURNING id
      `) as Array<{ id: number }>;
      recordId = rows[0]?.id;
      stored = true;
    } catch (err) {
      errors.push(
        `Neon: ${err instanceof Error ? err.message : "insert failed"}`,
      );
    }
  }

  const webhook = await emitWebhook(env, "agent.relay_message", "chatbot_relay", {
    recordId: recordId ?? null,
    sessionId: input.sessionId,
    name: input.name.trim(),
    email: input.email.trim(),
    subject: fullSubject,
    urgency: input.urgency ?? "normal",
    message: input.message.trim(),
  });

  if (!webhook.sent && webhook.error) {
    errors.push(`n8n: ${webhook.error}`);
  }

  if (stored || webhook.sent) {
    return {
      ok: true,
      stored,
      notified: webhook.sent,
      recordId,
    };
  }

  return {
    ok: false,
    stored,
    notified: false,
    error:
      errors.join("; ") ||
      "Neither Neon nor an n8n relay webhook is configured yet.",
  };
}
