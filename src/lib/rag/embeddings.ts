import type { PortfolioEnv } from "@/lib/ai/env";

export const EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";
export const EMBEDDING_DIMENSIONS = 768;

type WorkersAiEmbeddingOutput = {
  data?: number[][];
  shape?: number[];
};

const MAX_BATCH_SIZE = 32;

/**
 * Generate 768-dimensional embeddings using Cloudflare Workers AI
 * (`@cf/baai/bge-base-en-v1.5`). Batches automatically to stay under per-call
 * input limits.
 */
export async function embedTexts(
  ai: PortfolioEnv["AI"],
  texts: string[],
): Promise<number[][]> {
  if (texts.length === 0) return [];

  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += MAX_BATCH_SIZE) {
    const batch = texts.slice(i, i + MAX_BATCH_SIZE);
    const result = (await ai.run(EMBEDDING_MODEL as any, {
      text: batch,
    })) as WorkersAiEmbeddingOutput;

    if (!result?.data || result.data.length !== batch.length) {
      throw new Error(
        `Unexpected Workers AI embedding response (expected ${batch.length} vectors, got ${result?.data?.length ?? 0}).`,
      );
    }

    for (const vec of result.data) {
      if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(
          `Expected ${EMBEDDING_DIMENSIONS}-dim embedding, received ${vec?.length ?? 0}.`,
        );
      }
      vectors.push(vec);
    }
  }

  return vectors;
}

export async function embedQuery(
  ai: PortfolioEnv["AI"],
  query: string,
): Promise<number[]> {
  const [vec] = await embedTexts(ai, [query]);
  if (!vec) {
    throw new Error("Failed to embed query.");
  }
  return vec;
}

/**
 * Serialize a numeric vector to pgvector's text format (`[0.123,-0.456,...]`).
 */
export function toPgVectorLiteral(vec: number[]): string {
  return `[${vec.map((n) => (Number.isFinite(n) ? n : 0)).join(",")}]`;
}
