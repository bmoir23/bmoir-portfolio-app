# Portfolio AI Agent, Neon pgvector RAG & n8n Webhooks

This portfolio runs a stateful **Cloudflare Agents SDK** chatbot (`PortfolioAgent`, backed by a Durable Object with SQLite persistence) inside the same Cloudflare Worker as Astro (`src/worker.ts`).

## Architecture

- **Agent Runtime**: `PortfolioAgent` (`src/agents/portfolio-agent.ts`), extending `AIChatAgent` from `@cloudflare/ai-chat`, exported alongside the Astro handler in `src/worker.ts`.
- **LLM Routing**: `src/lib/ai/model.ts` defaults to Cloudflare Workers AI (`@cf/meta/llama-4-scout-17b-16e-instruct` with automatic fallback to `@cf/meta/llama-3.3-70b-instruct-fp8-fast`), optionally routed through Cloudflare AI Gateway (`AI_GATEWAY_ID`), or switched to OpenRouter (`LLM_PROVIDER=openrouter`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`) with automatic fallback to Workers AI on rate limits.
- **Vector RAG**: `src/lib/rag/` embeds `src/data/resume.tsx`, published Sanity `project` and `post` entries, and any markdown files placed in `content/rag/*.md` using Workers AI `@cf/baai/bge-base-en-v1.5` (768 dimensions) and stores them in Neon Postgres (`pgvector` + HNSW cosine index).
- **Tools**:
  - `searchKnowledge`: semantic retrieval over Neon `knowledge_chunks` with clickable portfolio citations.
  - `getAvailableSlots` & `bookMeeting`: Cal.com v2 API live availability & booking (gracefully falls back to `https://cal.com/bmoir/quick-meet` if no API key is configured).
  - `relayMessageToBrian`: stores visitor relays in Neon `contact_messages` (`source = 'chatbot_relay'`) and fires an instant signed `agent.relay_message` webhook to n8n.
- **Question Logging**: Every user turn logs the question, answer preview, top RAG similarity score, matched sources, and low-confidence flag into Neon `chat_questions` and optionally fires `agent.question_logged` to n8n.

---

## 1. Run the Neon Postgres Migration

Execute `sql/002_rag_and_chat.sql` once in your Neon SQL Editor or via `psql`:

```bash
psql "$NEON_DATABASE_URL" -f sql/002_rag_and_chat.sql
```

This enables `pgvector` and creates/updates:
- `contact_messages` (shared by `/api/contact` and `relayMessageToBrian`)
- `knowledge_chunks` (768-dim embeddings with HNSW index)
- `chat_questions` (visitor questions + RAG match confidence)

---

## 2. Configure Cloudflare Secrets

Keep non-secret defaults (`LLM_PROVIDER`, `WORKERS_AI_MODEL`, `N8N_LOG_ALL_QUESTIONS`) in `wrangler.jsonc`. Set secrets via Cloudflare Dashboard → Workers → Secrets (or `wrangler secret put`):

```bash
# Required for Neon DB + RAG + chat logs
wrangler secret put NEON_DATABASE_URL

# Required to trigger POST /api/rag/reindex
wrangler secret put RAG_REINDEX_SECRET

# Shared secret for X-Webhook-Signature HMAC verification in n8n
wrangler secret put WEBHOOK_SIGNING_SECRET

# n8n Webhook URLs
wrangler secret put N8N_CONTACT_WEBHOOK_URL
# Optional overrides (otherwise relay & meeting events fall back to N8N_CONTACT_WEBHOOK_URL):
wrangler secret put N8N_AGENT_RELAY_WEBHOOK_URL
wrangler secret put N8N_CHAT_QUESTIONS_WEBHOOK_URL
wrangler secret put N8N_MEETING_WEBHOOK_URL

# Optional: Cal.com v2 API for live slot lookup & booking in chat
wrangler secret put CALCOM_API_KEY
wrangler secret put CALCOM_EVENT_TYPE_ID

# Optional: OpenRouter via Cloudflare AI Gateway
wrangler secret put OPENROUTER_API_KEY
wrangler secret put OPENROUTER_MODEL
wrangler secret put CLOUDFLARE_ACCOUNT_ID
```

---

## 3. Index Your Knowledge Base (and Auto-Sync Sanity)

1. Drop any additional FAQs, resume notes, or consulting info as markdown files into `content/rag/*.md`.
2. Deploy or run locally, then trigger indexing:

```bash
RAG_REINDEX_SECRET="your-secret" BASE_URL="https://portfolio.brianmoir.dev" pnpm rag:ingest
```

3. **Auto-reindex on Sanity publish**:
   - In [sanity.io/manage](https://www.sanity.io/manage) → API → Webhooks, create a webhook pointing to:
     - URL: `https://portfolio.brianmoir.dev/api/rag/reindex`
     - Method: `POST`
     - Trigger on: Create, Update, Delete
     - Filter: `_type in ["project", "post"]`
     - HTTP Header: `x-rag-secret: <your RAG_REINDEX_SECRET>`

---

## 4. n8n Webhook Blueprint

All webhooks from `/api/contact` and `PortfolioAgent` share one signed JSON envelope:

```json
{
  "event": "contact.submitted | agent.relay_message | agent.question_logged | agent.meeting_booked",
  "eventId": "uuid",
  "timestamp": "2026-12-01T22:00:00.000Z",
  "source": "portfolio | chatbot_relay | chatbot",
  "data": { "...event-specific fields including Neon recordId..." }
}
```

Headers included on every webhook:
- `X-Webhook-Event`: event name
- `X-Webhook-Id`: unique UUID (use for idempotency)
- `X-Webhook-Signature`: `sha256=<hmac-sha256-hex>` (when `WEBHOOK_SIGNING_SECRET` is configured)

### Recommended n8n Workflow

1. **Webhook Trigger** (`POST /webhook/portfolio-events`)
2. **Code / Crypto Node (optional)**: verify `X-Webhook-Signature` against `WEBHOOK_SIGNING_SECRET` using HMAC-SHA256 over the raw body.
3. **Switch Node** on `{{$json.body.event}}`:
   - `contact.submitted`: Alert via Email / Slack / Discord / SMS + upsert into Notion CRM (includes `data.recordId` from Neon `contact_messages`).
   - `agent.relay_message`: High-priority alert ("Visitor relayed a message via AI Assistant", includes `data.urgency`, `data.name`, `data.email`, `data.message`, `data.recordId`).
   - `agent.question_logged`: Append to a Notion/Sheet "Visitor Questions" log, and alert immediately when `data.hadLowConfidence === true` so you know what to add to `content/rag/`.
   - `agent.meeting_booked`: Send confirmation alert with `data.start`, `data.name`, `data.email`, and `data.meetingUrl`.
