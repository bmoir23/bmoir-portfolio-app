import { neon } from "@neondatabase/serverless";
import type { PortfolioEnv } from "@/lib/ai/env";
import { getNeonUrl } from "@/lib/ai/env";
import { embedQuery, toPgVectorLiteral } from "@/lib/rag/embeddings";
import { collectStaticDocuments } from "@/lib/rag/sources";

export type RagMatch = {
  sourceType: string;
  sourceId: string;
  title: string;
  url: string | null;
  content: string;
  similarity: number;
};

export type RagSearchResult = {
  matches: RagMatch[];
  topSimilarity: number;
  usedFallback: boolean;
};

/**
 * Simple keyword fallback when Neon / pgvector is not configured yet (e.g. local
 * preview before running the SQL migration).
 */
function fallbackStaticSearch(query: string, limit: number): RagSearchResult {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  const docs = collectStaticDocuments();

  const scored = docs
    .map((doc) => {
      const haystack = `${doc.title}\n${doc.text}`.toLowerCase();
      let hits = 0;
      for (const term of terms) {
        if (haystack.includes(term)) hits++;
      }
      const similarity = terms.length > 0 ? hits / terms.length : 0.25;
      return {
        sourceType: doc.sourceType,
        sourceId: doc.sourceId,
        title: doc.title,
        url: doc.url,
        content: doc.text.slice(0, 1200),
        similarity: Number(similarity.toFixed(3)),
      };
    })
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);

  return {
    matches: scored,
    topSimilarity: scored[0]?.similarity ?? 0,
    usedFallback: true,
  };
}

/**
 * Retrieve top-k semantically similar knowledge chunks from Neon pgvector.
 */
export async function searchKnowledge(
  env: PortfolioEnv,
  query: string,
  options?: { limit?: number; minSimilarity?: number },
): Promise<RagSearchResult> {
  const limit = Math.min(Math.max(options?.limit ?? 5, 1), 10);
  const minSimilarity = options?.minSimilarity ?? 0.35;
  const neonUrl = getNeonUrl(env);

  if (!neonUrl || !env.AI) {
    return fallbackStaticSearch(query, limit);
  }

  try {
    const queryVector = await embedQuery(env.AI, query);
    const vecLiteral = toPgVectorLiteral(queryVector);
    const sql = neon(neonUrl);

    const rows = (await sql`
      SELECT
        source_type,
        source_id,
        title,
        url,
        content,
        1 - (embedding <=> ${vecLiteral}::vector) AS similarity
      FROM knowledge_chunks
      ORDER BY embedding <=> ${vecLiteral}::vector
      LIMIT ${limit}
    `) as Array<{
      source_type: string;
      source_id: string;
      title: string;
      url: string | null;
      content: string;
      similarity: number;
    }>;

    if (rows.length === 0) {
      return fallbackStaticSearch(query, limit);
    }

    const matches: RagMatch[] = rows
      .map((row) => ({
        sourceType: row.source_type,
        sourceId: row.source_id,
        title: row.title,
        url: row.url,
        content: row.content,
        similarity: Number(Number(row.similarity).toFixed(4)),
      }))
      .filter((m) => m.similarity >= minSimilarity);

    const topSimilarity = rows[0] ? Number(Number(rows[0].similarity).toFixed(4)) : 0;

    return {
      matches,
      topSimilarity,
      usedFallback: false,
    };
  } catch (err) {
    console.error("Neon pgvector search failed, falling back to static docs:", err);
    return fallbackStaticSearch(query, limit);
  }
}
