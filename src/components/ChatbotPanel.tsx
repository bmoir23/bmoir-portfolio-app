"use client";

import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { useAgent } from "agents/react";
import {
  getToolCallId,
  getToolOutput,
  getToolPartState,
  useAgentChat,
} from "@cloudflare/ai-chat/react";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  BookOpen,
  Bot,
  Calendar,
  CheckCircle2,
  ExternalLink,
  Loader2,
  MailCheck,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import Turnstile, { type TurnstileRef } from "@/components/turnstile";
import { cn } from "@/lib/utils";

type ChatbotPanelProps = {
  open: boolean;
  onClose: () => void;
  className?: string;
};

const SESSION_STORAGE_KEY = "bmoir_portfolio_chat_session_v1";
const TOKEN_STORAGE_PREFIX = "bmoir_portfolio_chat_token_v1:";
const ENV_TURNSTILE_SITE_KEY = import.meta.env
  .PUBLIC_TURNSTILE_SITE_KEY as string | undefined;

const STARTER_PROMPTS = [
  "Tell me about Brian's AI architecture & experience",
  "Schedule a quick call with Brian",
  "Leave a message for Brian",
];

function createSessionId(): string {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "");
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function loadOrCreateSessionId(): string {
  if (typeof window === "undefined") return "default";
  try {
    const existing = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,128}$/.test(existing)) {
      return existing;
    }
    const fresh = createSessionId();
    window.localStorage.setItem(SESSION_STORAGE_KEY, fresh);
    return fresh;
  } catch {
    return createSessionId();
  }
}

function readCachedToken(sessionId: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(`${TOKEN_STORAGE_PREFIX}${sessionId}`);
    if (!raw) return null;
    const dot = raw.indexOf(".");
    if (dot <= 0) return null;
    const exp = Number(raw.slice(0, dot));
    if (!Number.isFinite(exp) || exp <= Date.now() + 30_000) {
      window.sessionStorage.removeItem(`${TOKEN_STORAGE_PREFIX}${sessionId}`);
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

function formatSlotLabel(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

type ToolCardProps = {
  part: UIMessage["parts"][number];
  onPickSlot: (iso: string, label: string) => void;
};

function ToolPartCard({ part, onPickSlot }: ToolCardProps) {
  if (!isToolUIPart(part)) return null;
  const toolName = getToolName(part);
  const state = getToolPartState(part);
  const output = getToolOutput(part) as Record<string, unknown> | undefined;

  if (state === "loading" || state === "streaming") {
    const label =
      toolName === "searchKnowledge"
        ? "Searching portfolio knowledge base..."
        : toolName === "getAvailableSlots"
          ? "Checking Brian's calendar..."
          : toolName === "bookMeeting"
            ? "Confirming booking..."
            : toolName === "relayMessageToBrian"
              ? "Relaying message to Brian..."
              : `Running ${toolName}...`;

    return (
      <div className="my-1.5 flex items-center gap-2 rounded-xl border border-border/80 bg-background/70 px-3 py-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin shrink-0" />
        <span>{label}</span>
      </div>
    );
  }

  if (state === "error") {
    return (
      <div className="my-1.5 flex items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
        <AlertCircle className="size-3.5 shrink-0" />
        <span>Tool call failed ({toolName}).</span>
      </div>
    );
  }

  if (state !== "complete" || !output) return null;

  if (toolName === "searchKnowledge") {
    const results = Array.isArray(output.results)
      ? (output.results as Array<{ title?: string; url?: string | null }>)
      : [];
    const unique = results.filter(
      (r, idx, arr) =>
        r.title &&
        arr.findIndex((x) => x.title === r.title && x.url === r.url) === idx,
    );
    if (unique.length === 0) return null;
    return (
      <div className="my-1.5 flex flex-wrap gap-1.5">
        {unique.slice(0, 4).map((src, i) =>
          src.url ? (
            <a
              key={`${src.title}-${i}`}
              href={src.url}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-background/80 px-2.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground"
            >
              <BookOpen className="size-3 shrink-0" />
              <span className="max-w-[11rem] truncate">{src.title}</span>
            </a>
          ) : (
            <span
              key={`${src.title}-${i}`}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-background/80 px-2.5 py-0.5 text-[11px] text-muted-foreground"
            >
              <BookOpen className="size-3 shrink-0" />
              <span className="max-w-[11rem] truncate">{src.title}</span>
            </span>
          ),
        )}
      </div>
    );
  }

  if (toolName === "getAvailableSlots") {
    const slots = Array.isArray(output.slots)
      ? (output.slots as Array<{ start: string }>)
      : [];
    const bookingUrl =
      typeof output.bookingUrl === "string" ? output.bookingUrl : null;
    const timeZone =
      typeof output.timeZone === "string" ? output.timeZone : undefined;

    return (
      <div className="my-1.5 rounded-xl border border-border bg-background/80 p-2.5 text-xs">
        <div className="mb-1.5 flex items-center gap-1.5 font-medium text-foreground">
          <Calendar className="size-3.5 text-primary" />
          <span>Available times{timeZone ? ` (${timeZone})` : ""}</span>
        </div>
        {slots.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {slots.slice(0, 6).map((slot) => {
              const label = formatSlotLabel(slot.start, timeZone);
              return (
                <button
                  key={slot.start}
                  type="button"
                  onClick={() => onPickSlot(slot.start, label)}
                  className="rounded-lg border border-border bg-card px-2 py-1 text-[11px] text-foreground transition-colors hover:border-primary hover:bg-accent"
                >
                  {label}
                </button>
              );
            })}
          </div>
        ) : bookingUrl ? (
          <a
            href={bookingUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-2.5 py-1.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            <span>Open Cal.com booking page</span>
            <ExternalLink className="size-3" />
          </a>
        ) : null}
      </div>
    );
  }

  if (toolName === "bookMeeting") {
    const ok = Boolean(output.ok);
    const bookingUrl =
      typeof output.bookingUrl === "string" ? output.bookingUrl : null;
    const meetingUrl =
      typeof output.meetingUrl === "string" ? output.meetingUrl : null;
    const start = typeof output.start === "string" ? output.start : null;

    return (
      <div
        className={cn(
          "my-1.5 rounded-xl border p-2.5 text-xs",
          ok
            ? "border-emerald-500/40 bg-emerald-500/10 text-foreground"
            : "border-border bg-background/80 text-foreground",
        )}
      >
        <div className="flex items-center gap-1.5 font-medium">
          {ok ? (
            <CheckCircle2 className="size-3.5 text-emerald-500 shrink-0" />
          ) : (
            <Calendar className="size-3.5 text-primary shrink-0" />
          )}
          <span>{ok ? "Meeting confirmed" : "Complete booking on Cal.com"}</span>
        </div>
        {start ? (
          <p className="mt-1 text-[11px] text-muted-foreground">
            {formatSlotLabel(start)}
          </p>
        ) : null}
        {meetingUrl || bookingUrl ? (
          <a
            href={meetingUrl ?? bookingUrl ?? "#"}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-primary underline underline-offset-2"
          >
            <span>{meetingUrl ? "Join / view meeting" : "Open Cal.com link"}</span>
            <ExternalLink className="size-3" />
          </a>
        ) : null}
      </div>
    );
  }

  if (toolName === "relayMessageToBrian") {
    const ok = Boolean(output.ok);
    const notified = Boolean(output.notified);
    return (
      <div
        className={cn(
          "my-1.5 flex items-start gap-2 rounded-xl border p-2.5 text-xs",
          ok
            ? "border-emerald-500/40 bg-emerald-500/10 text-foreground"
            : "border-destructive/40 bg-destructive/10 text-destructive",
        )}
      >
        {ok ? (
          <MailCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
        ) : (
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
        )}
        <div>
          <p className="font-medium">
            {ok ? "Message sent to Brian" : "Could not relay message"}
          </p>
          <p className="text-[11px] text-muted-foreground">
            {ok
              ? notified
                ? "Saved to inbox and Brian was notified immediately."
                : "Saved to Brian's inbox."
              : typeof output.error === "string"
                ? output.error
                : "Please use the /contact page instead."}
          </p>
        </div>
      </div>
    );
  }

  return null;
}

type LiveChatSessionProps = {
  sessionId: string;
  chatToken: string | null;
  onResetSession: () => void;
  onAuthRejected: () => void;
};

function LiveChatSession({
  sessionId,
  chatToken,
  onResetSession,
  onAuthRejected,
}: LiveChatSessionProps) {
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const agent = useAgent({
    agent: "PortfolioAgent",
    name: sessionId,
    ...(chatToken ? { query: { token: chatToken } } : {}),
  });

  const {
    messages,
    sendMessage,
    stop,
    clearHistory,
    regenerate,
    clearError,
    status,
    isStreaming,
    error,
    connectionError,
  } = useAgentChat({ agent });

  const busy = status === "submitted" || status === "streaming" || isStreaming;

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, busy]);

  useEffect(() => {
    if (connectionError && connectionError.code === 4403) {
      onAuthRejected();
    }
  }, [connectionError, onAuthRejected]);

  const submitText = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setInput("");
    if (error) clearError();
    await sendMessage({
      role: "user",
      parts: [{ type: "text", text: trimmed }],
    });
  };

  const handleSubmit = (event: SyntheticEvent) => {
    event.preventDefault();
    void submitText(input);
  };

  const handleNewChat = () => {
    clearHistory();
    onResetSession();
  };

  return (
    <>
      <div
        ref={scrollRef}
        className="flex h-80 max-h-[60dvh] flex-col gap-3 overflow-y-auto px-4 py-4"
      >
        {messages.length === 0 ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-start gap-2">
              <div className="grid size-7 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
                <Bot className="size-3.5" />
              </div>
              <div className="rounded-2xl rounded-tl-sm bg-muted px-3 py-2 text-sm text-foreground">
                Hi! I&apos;m Brian&apos;s AI assistant. Ask me about his projects,
                experience, or stack — or ask me to schedule a call or relay a
                note directly to him.
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5 pl-9">
              {STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => void submitText(prompt)}
                  className="rounded-full border border-border bg-background/80 px-3 py-1 text-left text-xs text-muted-foreground transition-colors hover:border-foreground/40 hover:bg-accent hover:text-foreground"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((message) => {
            const isUser = message.role === "user";
            return (
              <div
                key={message.id}
                className={cn(
                  "flex items-start gap-2",
                  isUser ? "justify-end" : "justify-start",
                )}
              >
                {!isUser ? (
                  <div className="grid size-7 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
                    <Bot className="size-3.5" />
                  </div>
                ) : null}
                <div
                  className={cn(
                    "max-w-[84%] rounded-2xl px-3 py-2 text-sm",
                    isUser
                      ? "rounded-tr-sm bg-primary text-primary-foreground"
                      : "rounded-tl-sm bg-muted text-foreground",
                  )}
                >
                  {message.parts.map((part, idx) => {
                    if (part.type === "text") {
                      if (!part.text.trim()) return null;
                      if (isUser) {
                        return (
                          <p key={idx} className="whitespace-pre-wrap break-words">
                            {part.text}
                          </p>
                        );
                      }
                      return (
                        <div
                          key={idx}
                          className="prose prose-sm dark:prose-invert max-w-none break-words [&>p]:my-1 [&>ul]:my-1 [&>ol]:my-1 [&_a]:text-primary [&_a]:underline"
                        >
                          <ReactMarkdown remarkPlugins={[remarkGfm]}>
                            {part.text}
                          </ReactMarkdown>
                        </div>
                      );
                    }

                    if (isToolUIPart(part)) {
                      return (
                        <ToolPartCard
                          key={getToolCallId(part) || idx}
                          part={part}
                          onPickSlot={(iso, label) => {
                            void submitText(
                              `I'd like to book the ${label} slot (${iso}).`,
                            );
                          }}
                        />
                      );
                    }

                    return null;
                  })}
                </div>
              </div>
            );
          })
        )}

        {status === "submitted" ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <div className="grid size-7 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
              <Loader2 className="size-3.5 animate-spin" />
            </div>
            <span>Thinking...</span>
          </div>
        ) : null}

        {error || connectionError ? (
          <div
            role="alert"
            className="flex items-start justify-between gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <div className="flex items-start gap-1.5">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>
                {error?.message ||
                  connectionError?.reason ||
                  "Connection error. Please try again."}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                clearError();
                void regenerate();
              }}
              className="shrink-0 font-medium underline underline-offset-2"
            >
              Retry
            </button>
          </div>
        ) : null}
      </div>

      {/* Composer */}
      <form
        onSubmit={handleSubmit}
        className="flex items-center gap-2 border-t border-border px-3 py-2.5"
      >
        {messages.length > 0 ? (
          <button
            type="button"
            onClick={handleNewChat}
            title="Start new chat"
            aria-label="Start new chat"
            className="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <RotateCcw className="size-3.5" />
          </button>
        ) : null}
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={busy}
          aria-label="Message Brian's AI assistant"
          placeholder="Ask about projects, skills, or book a call..."
          className="h-9 flex-1 rounded-full border border-input bg-background/80 px-3.5 text-sm text-foreground placeholder:text-muted-foreground/75 focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60"
        />
        {busy ? (
          <button
            type="button"
            onClick={() => void stop()}
            aria-label="Stop response"
            className="grid size-9 shrink-0 place-items-center rounded-full bg-destructive text-destructive-foreground transition-opacity hover:opacity-90"
          >
            <Square className="size-3.5 fill-current" />
          </button>
        ) : (
          <button
            type="submit"
            disabled={!input.trim()}
            aria-label="Send message"
            className="grid size-9 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Send className="size-4" />
          </button>
        )}
      </form>
    </>
  );
}

export default function ChatbotPanel({
  open,
  onClose,
  className,
}: ChatbotPanelProps) {
  const [sessionId, setSessionId] = useState<string>(loadOrCreateSessionId);
  const [chatToken, setChatToken] = useState<string | null>(() =>
    readCachedToken(loadOrCreateSessionId()),
  );
  const [verified, setVerified] = useState<boolean>(() =>
    Boolean(readCachedToken(loadOrCreateSessionId())),
  );
  const [probing, setProbing] = useState(!verified);
  const [configError, setConfigError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const turnstileRef = useRef<TurnstileRef | null>(null);

  // Ask the server whether Turnstile is required. The server is the source of
  // truth: if it requires a token but this build has no site key, surface a
  // configuration error instead of marking the session verified.
  useEffect(() => {
    if (!open || verified) return;
    let cancelled = false;
    setProbing(true);
    void fetch("/api/chat/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    })
      .then((res) => res.json() as Promise<{ ok?: boolean; turnstileRequired?: boolean }>)
      .then((data) => {
        if (cancelled) return;
        if (data.ok && data.turnstileRequired === false) {
          setVerified(true);
        } else if (data.turnstileRequired && !ENV_TURNSTILE_SITE_KEY) {
          setConfigError(
            "Chat verification is misconfigured: the server requires Turnstile but PUBLIC_TURNSTILE_SITE_KEY is missing from this build.",
          );
        }
      })
      .catch(() => {
        /* fall through to the Turnstile widget */
      })
      .finally(() => {
        if (!cancelled) setProbing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, verified, sessionId]);

  if (!open) return null;

  const handleTurnstileToken = async (turnstileToken: string) => {
    setVerifying(true);
    setVerifyError(null);
    try {
      const res = await fetch("/api/chat/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, turnstileToken }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        token?: string | null;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setVerifyError(data.error ?? "Security verification failed.");
        turnstileRef.current?.reset();
        return;
      }
      if (data.token) {
        try {
          window.sessionStorage.setItem(
            `${TOKEN_STORAGE_PREFIX}${sessionId}`,
            data.token,
          );
        } catch {
          /* ignore storage quota errors */
        }
        setChatToken(data.token);
      }
      setVerified(true);
    } catch {
      setVerifyError("Could not reach verification server. Please retry.");
      turnstileRef.current?.reset();
    } finally {
      setVerifying(false);
    }
  };

  const handleResetSession = () => {
    const fresh = createSessionId();
    try {
      window.localStorage.setItem(SESSION_STORAGE_KEY, fresh);
    } catch {
      /* ignore */
    }
    setSessionId(fresh);
    setChatToken(null);
    setVerified(false);
    setConfigError(null);
  };

  return (
    <div
      role="dialog"
      aria-label="Brian's AI assistant"
      className={cn(
        "pointer-events-auto w-[min(24rem,calc(100vw-2rem))] origin-bottom-right overflow-hidden rounded-2xl border border-border bg-card/95 shadow-[0_20px_60px_-15px_rgba(0,0,0,0.35)] backdrop-blur-xl",
        className,
      )}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-3">
        <div className="flex items-center gap-2">
          <div className="grid size-8 place-items-center rounded-full bg-primary text-primary-foreground">
            <Bot className="size-4" />
          </div>
          <div className="flex flex-col leading-tight">
            <span className="text-sm font-semibold text-foreground">
              AI Assistant
            </span>
            <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <Sparkles className="size-3" />
              Cloudflare Agent · RAG &amp; Scheduling
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close chat"
          className="grid size-7 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </div>

      {verified ? (
        <LiveChatSession
          key={sessionId}
          sessionId={sessionId}
          chatToken={chatToken}
          onResetSession={handleResetSession}
          onAuthRejected={() => {
            setChatToken(null);
            setVerified(false);
          }}
        />
      ) : (
        <div className="flex flex-col items-center gap-3 px-5 py-6 text-center">
          <div className="grid size-10 place-items-center rounded-full bg-primary/10 text-primary">
            <ShieldCheck className="size-5" />
          </div>
          <div>
            <p className="text-sm font-medium text-foreground">
              Quick security check
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Verify once to start chatting with Brian&apos;s AI assistant.
            </p>
          </div>
          {configError ? (
            <p role="alert" className="text-xs text-destructive">
              {configError}
            </p>
          ) : probing && !ENV_TURNSTILE_SITE_KEY ? (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              <span>Checking chat availability...</span>
            </div>
          ) : null}
          {ENV_TURNSTILE_SITE_KEY && !configError ? (
            <Turnstile
              ref={turnstileRef}
              siteKey={ENV_TURNSTILE_SITE_KEY}
              action="chat"
              onToken={(token) => void handleTurnstileToken(token)}
              onError={() =>
                setVerifyError("Security widget failed to load. Please retry.")
              }
            />
          ) : null}
          {verifying ? (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              <span>Verifying session...</span>
            </div>
          ) : null}
          {verifyError ? (
            <p role="alert" className="text-xs text-destructive">
              {verifyError}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
