-- Neon Postgres schema for Portfolio Vector RAG, chat question logging,
-- and unified contact / chatbot relay messages.
--
-- Run once in the Neon SQL Editor or via `psql "$NEON_DATABASE_URL" -f sql/002_rag_and_chat.sql`.

CREATE EXTENSION IF NOT EXISTS vector;

-- Ensure contact_messages exists (shared by /api/contact and chatbot relay tool).
CREATE TABLE IF NOT EXISTS contact_messages (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        TEXT        NOT NULL,
  email       TEXT        NOT NULL,
  subject     TEXT,
  message     TEXT        NOT NULL,
  source      TEXT        NOT NULL DEFAULT 'portfolio',
  ip          TEXT,
  user_agent  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS contact_messages_created_at_idx
  ON contact_messages (created_at DESC);

CREATE INDEX IF NOT EXISTS contact_messages_source_idx
  ON contact_messages (source, created_at DESC);

-- Embedded knowledge chunks for RAG (Workers AI @cf/baai/bge-base-en-v1.5 = 768 dims).
CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_type  TEXT        NOT NULL, -- 'resume' | 'project' | 'blog' | 'faq'
  source_id    TEXT        NOT NULL,
  title        TEXT        NOT NULL,
  url          TEXT,
  chunk_index  INT         NOT NULL DEFAULT 0,
  content      TEXT        NOT NULL,
  content_hash TEXT        NOT NULL,
  metadata     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  embedding    vector(768) NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_chunks_source_unique UNIQUE (source_type, source_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS knowledge_chunks_source_idx
  ON knowledge_chunks (source_type, source_id);

CREATE INDEX IF NOT EXISTS knowledge_chunks_embedding_hnsw_idx
  ON knowledge_chunks
  USING hnsw (embedding vector_cosine_ops);

-- Log of visitor questions asked to the chatbot (used for RAG feedback & alerts).
CREATE TABLE IF NOT EXISTS chat_questions (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id         TEXT        NOT NULL,
  question           TEXT        NOT NULL,
  answer_preview     TEXT,
  top_similarity     REAL,
  matched_sources    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  had_low_confidence BOOLEAN     NOT NULL DEFAULT false,
  tool_calls         JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chat_questions_created_at_idx
  ON chat_questions (created_at DESC);

CREATE INDEX IF NOT EXISTS chat_questions_low_confidence_idx
  ON chat_questions (had_low_confidence, created_at DESC);

-- Single-row expiring lock that serializes /api/rag/reindex runs.
CREATE TABLE IF NOT EXISTS rag_reindex_lock (
  id           INT         PRIMARY KEY,
  locked_until TIMESTAMPTZ NOT NULL DEFAULT now()
);
