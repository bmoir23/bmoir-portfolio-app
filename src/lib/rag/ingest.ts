import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import type { PortfolioEnv } from "@/lib/ai/env";
import { getNeonUrl } from "@/lib/ai/env";
import { chunkDocument, type RagChunk, type RagDocument } from "@/lib/rag/chunker";
import { embedTexts, toPgVectorLiteral } from "@/lib/rag/embeddings";
import {
  collectSanityDocuments,
  collectStaticDocuments,
} from "@/lib/rag/sources";

export class ReindexInProgressError extends Error {
  constructor() {
    super("A reindex is already running. Try again in a few minutes.");
    this.name = "ReindexInProgressError";
  }
}

const SANITY_SOURCE_TYPES = new Set(["project", "blog"]);

export type IngestSummary = {
  /** False when Sanity could not be read; Sanity-backed chunks were left untouched. */
  sanityComplete: boolean;
  sanityError?: string;
  totalDocuments: number;
  totalChunks: number;
  embedded: number;
  skippedUnchanged: number;
  deletedStale: number;
  bySourceType: Record<string, number>;
};

/**
 * Rebuild / sync Neon `knowledge_chunks` from resume data, `content/rag/*.md`,
 * and published Sanity projects & blog posts.
 *
 * Unchanged chunks (matching `content_hash`) skip re-embedding to keep Workers
 * AI neuron usage low; removed or shrunk documents have stale chunks pruned.
 */
export async function ingestAllKnowledge(
  env: PortfolioEnv,
  options?: { force?: boolean },
): Promise<IngestSummary> {
  const neonUrl = getNeonUrl(env);
  if (!neonUrl) {
    throw new Error("NEON_DATABASE_URL is not configured.");
  }
  if (!env.AI) {
    throw new Error("Cloudflare Workers AI binding (env.AI) is not available.");
  }

  const sql = neon(neonUrl);

  // Serialize reindex runs with an expiring lock row (HTTP-mode Neon has no
  // session-level advisory locks) so an older snapshot cannot overwrite a newer one.
  const acquired = (await sql`
    INSERT INTO rag_reindex_lock (id, locked_until)
    VALUES (1, now() + interval '5 minutes')
    ON CONFLICT (id) DO UPDATE SET locked_until = EXCLUDED.locked_until
    WHERE rag_reindex_lock.locked_until < now()
    RETURNING id
  `) as Array<{ id: number }>;
  if (acquired.length === 0) {
    throw new ReindexInProgressError();
  }

  try {
    return await runIngest(env, sql, options);
  } finally {
    await sql`UPDATE rag_reindex_lock SET locked_until = now() WHERE id = 1`.catch(
      () => undefined,
    );
  }
}

async function runIngest(
  env: PortfolioEnv,
  sql: NeonQueryFunction<false, false>,
  options?: { force?: boolean },
): Promise<IngestSummary> {
  const staticDocs = collectStaticDocuments();
  let sanityDocs: RagDocument[] = [];
  let sanityComplete = true;
  let sanityError: string | undefined;
  try {
    sanityDocs = await collectSanityDocuments(env);
  } catch (err) {
    sanityComplete = false;
    sanityError = err instanceof Error ? err.message : "Sanity fetch failed";
    console.error("RAG reindex: Sanity snapshot incomplete, keeping existing chunks:", err);
  }
  const allDocs = [...staticDocs, ...sanityDocs];

  const allChunks: RagChunk[] = [];
  const bySourceType: Record<string, number> = {};

  for (const doc of allDocs) {
    const chunks = await chunkDocument(doc);
    bySourceType[doc.sourceType] =
      (bySourceType[doc.sourceType] ?? 0) + chunks.length;
    allChunks.push(...chunks);
  }

  // Fetch existing hashes so unchanged chunks don't get re-embedded.
  const existingRows = (await sql`
    SELECT source_type, source_id, chunk_index, content_hash
    FROM knowledge_chunks
  `) as Array<{
    source_type: string;
    source_id: string;
    chunk_index: number;
    content_hash: string;
  }>;

  const existingByKey = new Map<string, string>();
  for (const row of existingRows) {
    existingByKey.set(
      `${row.source_type}::${row.source_id}::${row.chunk_index}`,
      row.content_hash,
    );
  }

  const activeKeys = new Set<string>();
  const toEmbed: RagChunk[] = [];
  let skippedUnchanged = 0;

  for (const chunk of allChunks) {
    const key = `${chunk.sourceType}::${chunk.sourceId}::${chunk.chunkIndex}`;
    activeKeys.add(key);
    const prevHash = existingByKey.get(key);
    if (!options?.force && prevHash === chunk.contentHash) {
      skippedUnchanged++;
    } else {
      toEmbed.push(chunk);
    }
  }

  if (toEmbed.length > 0) {
    const vectors = await embedTexts(
      env.AI,
      toEmbed.map((c) => c.content),
    );

    for (let i = 0; i < toEmbed.length; i++) {
      const chunk = toEmbed[i];
      const vecLiteral = toPgVectorLiteral(vectors[i]);

      await sql`
        INSERT INTO knowledge_chunks (
          source_type,
          source_id,
          title,
          url,
          chunk_index,
          content,
          content_hash,
          metadata,
          embedding,
          updated_at
        )
        VALUES (
          ${chunk.sourceType},
          ${chunk.sourceId},
          ${chunk.title},
          ${chunk.url},
          ${chunk.chunkIndex},
          ${chunk.content},
          ${chunk.contentHash},
          ${JSON.stringify(chunk.metadata)}::jsonb,
          ${vecLiteral}::vector,
          now()
        )
        ON CONFLICT (source_type, source_id, chunk_index)
        DO UPDATE SET
          title = EXCLUDED.title,
          url = EXCLUDED.url,
          content = EXCLUDED.content,
          content_hash = EXCLUDED.content_hash,
          metadata = EXCLUDED.metadata,
          embedding = EXCLUDED.embedding,
          updated_at = now()
      `;
    }
  }

  // Delete chunks that no longer exist in the current source snapshot.
  let deletedStale = 0;
  for (const row of existingRows) {
    const key = `${row.source_type}::${row.source_id}::${row.chunk_index}`;
    if (!sanityComplete && SANITY_SOURCE_TYPES.has(row.source_type)) continue;
    if (!activeKeys.has(key)) {
      await sql`
        DELETE FROM knowledge_chunks
        WHERE source_type = ${row.source_type}
          AND source_id = ${row.source_id}
          AND chunk_index = ${row.chunk_index}
      `;
      deletedStale++;
    }
  }

  return {
    sanityComplete,
    ...(sanityError ? { sanityError } : {}),
    totalDocuments: allDocs.length,
    totalChunks: allChunks.length,
    embedded: toEmbed.length,
    skippedUnchanged,
    deletedStale,
    bySourceType,
  };
}
