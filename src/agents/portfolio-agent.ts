import { AIChatAgent } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  pruneMessages,
  stepCountIs,
  streamText,
  tool,
  type UIMessage,
} from "ai";
import { z } from "zod";
import { DATA } from "@/data/resume";
import type { PortfolioEnv } from "@/lib/ai/env";
import { resolveChatModel } from "@/lib/ai/model";
import {
  bookMeeting,
  getAvailableSlots,
  getPublicCalUrl,
  isCalConfigured,
} from "@/lib/calcom";
import {
  dedupeResult,
  rememberOfferedSlots,
  sha256Short,
  takeRateLimit,
  wasSlotOffered,
} from "@/lib/ai/limits";
import { logChatQuestion, storeAgentRelayMessage } from "@/lib/chat-store";
import { searchKnowledge, type RagMatch } from "@/lib/rag/retrieve";
import { emitWebhook } from "@/lib/webhooks";

const LOW_CONFIDENCE_THRESHOLD = 0.52;
// Keyword fallback scores are the fraction of query terms matched, not cosine similarity.
const LOW_CONFIDENCE_THRESHOLD_FALLBACK = 0.4;

const TURNS_PER_MINUTE = 10;
const TURNS_PER_DAY = 120;
const RELAYS_PER_HOUR = 3;
const BOOKINGS_PER_DAY = 2;

function extractTextFromUIMessage(message: UIMessage | undefined): string {
  if (!message) return "";
  if (Array.isArray(message.parts)) {
    return message.parts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n")
      .trim();
  }
  return "";
}

function formatRagContext(matches: RagMatch[]): string {
  if (matches.length === 0) {
    return "No strongly matching knowledge-base excerpts were retrieved for this turn.";
  }
  return matches
    .map((m, i) => {
      const link = m.url ? ` (${m.url})` : "";
      return `[${i + 1}] ${m.title}${link} [score=${m.similarity.toFixed(2)}]\n${m.content}`;
    })
    .join("\n\n---\n\n");
}

function buildSystemPrompt(ragContext: string): string {
  const calUrl = getPublicCalUrl();
  return `You are Brian Moir's AI Portfolio Assistant on ${DATA.url}.

Persona & Rules:
- Be concise, warm, accurate, and grounded strictly in the retrieved context and tool outputs.
- Never fabricate projects, employment dates, employers, or availability. If the retrieved context doesn't answer something, say so honestly and offer to relay the question directly to Brian via the \`relayMessageToBrian\` tool.
- Include clickable markdown links to portfolio pages when citing projects, blog posts, or contact sections (e.g. \`[View projects](/projects)\`, \`[Contact](/contact)\`).
- Meeting scheduling: when a visitor wants to schedule a call, ask for their timezone if unknown, call \`getAvailableSlots\`, present 3-5 clear times, and only call \`bookMeeting\` AFTER the visitor confirms their name, email, and chosen slot. If direct API booking is unavailable, share ${calUrl}.
- Relaying messages / alerts: when a visitor asks you to notify Brian, pass along a note, or leave an urgent inquiry, collect their name, email, and message (if not already given) and call \`relayMessageToBrian\`.
- Keep responses tight (short paragraphs or bullet points) so they read cleanly inside a compact chat drawer.

Retrieved Knowledge Base Context for this turn:
${ragContext}`;
}

/**
 * Stateful Cloudflare Agent backing the portfolio chatbot.
 *
 * Persists visitor conversation history in Durable Object SQLite, streams
 * responses via AI SDK over WebSockets, grounds answers in Neon pgvector RAG,
 * schedules calls with Cal.com, relays visitor messages to Neon + n8n, and
 * logs every visitor question for RAG feedback.
 */
type OnChatFinish = Parameters<AIChatAgent<PortfolioEnv>["onChatMessage"]>[0];

export class PortfolioAgent extends AIChatAgent<PortfolioEnv> {
  maxPersistedMessages = 60;

  async onChatMessage(
    onFinish: OnChatFinish,
    options?: {
      requestId: string;
      abortSignal?: AbortSignal;
      body?: Record<string, unknown>;
      continuation?: boolean;
    },
  ): Promise<Response | undefined> {
    const storage = this.ctx.storage;
    if (!options?.continuation) {
      const withinMinute = await takeRateLimit(storage, "turn-min", TURNS_PER_MINUTE, 60_000);
      const withinDay = withinMinute
        ? await takeRateLimit(storage, "turn-day", TURNS_PER_DAY, 24 * 60 * 60_000)
        : false;
      if (!withinMinute || !withinDay) {
        throw new Error("You're sending messages too quickly. Please wait a moment and try again.");
      }
    }

    const latestUserMessage = [...this.messages]
      .reverse()
      .find((m) => m.role === "user");
    const userQuestion = extractTextFromUIMessage(latestUserMessage);

    // Pre-fetch RAG context for the latest user question so answers are grounded
    // immediately and we capture similarity telemetry for `chat_questions`.
    const initialRag = userQuestion
      ? await searchKnowledge(this.env, userQuestion, { limit: 5 })
      : { matches: [], topSimilarity: 0, usedFallback: true };

    const ragMatches = new Map<string, RagMatch>();
    for (const m of initialRag.matches) {
      ragMatches.set(`${m.sourceType}:${m.sourceId}:${m.title}`, m);
    }
    let bestSimilarity = initialRag.topSimilarity;
    const toolsUsed = new Set<string>();
    const sessionId = this.name || "default";

    const tools = {
      searchKnowledge: tool({
        description:
          "Search Brian Moir's vector knowledge base (resume, work history, skills, Sanity projects, blog posts, and FAQs) for specific details.",
        inputSchema: z.object({
          query: z
            .string()
            .min(2)
            .max(400)
            .describe("Semantic search query about Brian's work, skills, or projects."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(8)
            .optional()
            .describe("Maximum chunks to return (default 5)."),
        }),
        execute: async ({ query, limit }) => {
          toolsUsed.add("searchKnowledge");
          const res = await searchKnowledge(this.env, query, { limit: limit ?? 5 });
          if (res.topSimilarity > bestSimilarity) {
            bestSimilarity = res.topSimilarity;
          }
          for (const m of res.matches) {
            ragMatches.set(`${m.sourceType}:${m.sourceId}:${m.title}`, m);
          }
          return {
            topSimilarity: res.topSimilarity,
            usedFallback: res.usedFallback,
            results: res.matches.map((m) => ({
              title: m.title,
              url: m.url,
              sourceType: m.sourceType,
              similarity: m.similarity,
              excerpt: m.content.slice(0, 700),
            })),
          };
        },
      }),

      getAvailableSlots: tool({
        description:
          "Look up Brian's upcoming available meeting slots on Cal.com for scheduling a call.",
        inputSchema: z.object({
          timeZone: z
            .string()
            .optional()
            .describe("IANA timezone (e.g. America/New_York, America/Los_Angeles)."),
          startDate: z
            .string()
            .optional()
            .describe("Optional ISO date string for range start."),
          endDate: z
            .string()
            .optional()
            .describe("Optional ISO date string for range end."),
        }),
        execute: async ({ timeZone, startDate, endDate }) => {
          toolsUsed.add("getAvailableSlots");
          const result = await getAvailableSlots(this.env, { timeZone, startDate, endDate });
          if (result.slots.length > 0) {
            await rememberOfferedSlots(
              storage,
              result.slots.map((slot) => slot.start),
            );
          }
          return result;
        },
      }),

      bookMeeting: tool({
        description:
          "Book a confirmed meeting with Brian on Cal.com after the visitor has provided their name, email, and chosen slot.",
        inputSchema: z.object({
          start: z
            .string()
            .describe("ISO-8601 start timestamp of the selected slot."),
          name: z.string().min(1).max(150).describe("Visitor's full name."),
          email: z.email().describe("Visitor's email address."),
          timeZone: z
            .string()
            .default("America/New_York")
            .describe("Visitor's IANA timezone."),
          notes: z
            .string()
            .max(1000)
            .optional()
            .describe("Agenda or context for the call."),
        }),
        execute: async ({ start, name, email, timeZone, notes }) => {
          toolsUsed.add("bookMeeting");

          // Only book a slot this session was actually offered; the model's
          // own claim of visitor confirmation is not trusted.
          if (isCalConfigured(this.env) && !(await wasSlotOffered(storage, start))) {
            return {
              ok: false,
              configured: true,
              bookingUrl: getPublicCalUrl(),
              message:
                "That time was not offered in this chat. Call getAvailableSlots, let the visitor pick one of the returned times, then book it.",
            };
          }

          const key = await sha256Short(`book:${start}:${email.toLowerCase()}`);
          return dedupeResult(
            storage,
            key,
            24 * 60 * 60_000,
            async () => {
              if (!(await takeRateLimit(storage, "book-day", BOOKINGS_PER_DAY, 24 * 60 * 60_000))) {
                return {
                  ok: false,
                  configured: true,
                  bookingUrl: getPublicCalUrl(),
                  message: `Booking limit reached for this chat. Please use ${getPublicCalUrl()} instead.`,
                };
              }
              const result = await bookMeeting(this.env, {
                start,
                name,
                email,
                timeZone,
                notes,
              });
              if (result.ok) {
                this.ctx.waitUntil(
                  emitWebhook(this.env, "agent.meeting_booked", "chatbot", {
                    sessionId,
                    name,
                    email,
                    start: result.start ?? start,
                    timeZone,
                    notes: notes ?? null,
                    bookingUid: result.bookingUid ?? null,
                    meetingUrl: result.meetingUrl ?? null,
                  }),
                );
              }
              return result;
            },
            (value) => value.ok,
          );
        },
      }),

      relayMessageToBrian: tool({
        description:
          "Send a direct alert/message from the visitor to Brian. Stores the message in Neon Postgres and dispatches an instant notification webhook via n8n.",
        inputSchema: z.object({
          name: z.string().min(1).max(200).describe("Visitor's name."),
          email: z.email().describe("Visitor's email so Brian can reply."),
          subject: z
            .string()
            .max(200)
            .optional()
            .describe("Short topic/subject for the note."),
          message: z
            .string()
            .min(1)
            .max(4000)
            .describe("The message the visitor wants relayed to Brian."),
          urgency: z
            .enum(["low", "normal", "high"])
            .optional()
            .describe("Urgency level (default normal)."),
        }),
        execute: async ({ name, email, subject, message, urgency }) => {
          toolsUsed.add("relayMessageToBrian");
          const key = await sha256Short(
            `relay:${email.toLowerCase()}:${subject ?? ""}:${message}`,
          );
          return dedupeResult(
            storage,
            key,
            60 * 60_000,
            async () => {
              if (!(await takeRateLimit(storage, "relay-hour", RELAYS_PER_HOUR, 60 * 60_000))) {
                return {
                  ok: false,
                  stored: false,
                  notified: false,
                  error:
                    "Message limit reached for this chat. Please use the /contact page for further messages.",
                };
              }
              return storeAgentRelayMessage(this.env, {
                sessionId,
                name,
                email,
                subject,
                message,
                urgency,
              });
            },
            (value) => value.ok,
          );
        },
      }),
    };

    const modelMessages = pruneMessages({
      messages: await convertToModelMessages(this.messages),
      toolCalls: "before-last-2-messages",
    });

    const system = buildSystemPrompt(formatRagContext(initialRag.matches));
    const modelCfg = resolveChatModel(this.env);

    const wrappedOnFinish: OnChatFinish = async (event) => {
      try {
        await onFinish(event);
      } finally {
        if (userQuestion && !options?.continuation) {
          const sources = Array.from(ragMatches.values())
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, 5)
            .map((m) => ({
              title: m.title,
              url: m.url,
              similarity: m.similarity,
            }));

          const threshold = initialRag.usedFallback
            ? LOW_CONFIDENCE_THRESHOLD_FALLBACK
            : LOW_CONFIDENCE_THRESHOLD;
          const hadLowConfidence = sources.length === 0 || bestSimilarity < threshold;

          this.ctx.waitUntil(
            logChatQuestion(this.env, {
              sessionId,
              question: userQuestion,
              answerPreview: event.text ?? "",
              topSimilarity: initialRag.usedFallback ? null : bestSimilarity,
              matchedSources: sources,
              hadLowConfidence,
              toolCalls: Array.from(toolsUsed),
            }),
          );
        }
      }
    };

    const result = streamText({
      model: modelCfg.model,
      system,
      messages: modelMessages,
      tools,
      stopWhen: stepCountIs(5),
      abortSignal: options?.abortSignal,
      onFinish: wrappedOnFinish,
    });

    return result.toUIMessageStreamResponse();
  }
}
