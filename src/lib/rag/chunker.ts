export type RagSourceType = "resume" | "project" | "blog" | "faq";

export type RagDocument = {
  sourceType: RagSourceType;
  sourceId: string;
  title: string;
  url: string | null;
  text: string;
  metadata?: Record<string, unknown>;
};

export type RagChunk = {
  sourceType: RagSourceType;
  sourceId: string;
  title: string;
  url: string | null;
  chunkIndex: number;
  content: string;
  contentHash: string;
  metadata: Record<string, unknown>;
};

const DEFAULT_MAX_CHARS = 1200;
const DEFAULT_OVERLAP_CHARS = 180;

/**
 * Split markdown/plain text into overlapping chunks preferring heading and
 * paragraph boundaries so semantic context stays intact.
 */
export function splitIntoChunks(
  rawText: string,
  maxChars = DEFAULT_MAX_CHARS,
  overlapChars = DEFAULT_OVERLAP_CHARS,
): string[] {
  const text = rawText.replace(/\r\n/g, "\n").trim();
  if (!text) return [];
  if (text.length <= maxChars) return [text];

  const blocks = text
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = "";

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(trimmed);
  };

  for (const block of blocks) {
    if (block.length > maxChars) {
      // Flush accumulated blocks first, then slice the oversized block by sentence/chars.
      if (current) {
        pushCurrent();
        current = "";
      }
      let cursor = 0;
      while (cursor < block.length) {
        let end = Math.min(cursor + maxChars, block.length);
        if (end < block.length) {
          const lastBreak = Math.max(
            block.lastIndexOf(". ", end),
            block.lastIndexOf("\n", end),
            block.lastIndexOf(" ", end),
          );
          if (lastBreak > cursor + Math.floor(maxChars * 0.5)) {
            end = lastBreak + 1;
          }
        }
        chunks.push(block.slice(cursor, end).trim());
        if (end >= block.length) break;
        cursor = Math.max(cursor + 1, end - overlapChars);
      }
      continue;
    }

    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      pushCurrent();
      const tail =
        overlapChars > 0 && current.length > overlapChars
          ? current.slice(-overlapChars).trim()
          : "";
      current = tail ? `${tail}\n\n${block}` : block;
      if (current.length > maxChars) {
        current = block;
      }
    }
  }

  pushCurrent();
  return chunks;
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function chunkDocument(doc: RagDocument): Promise<RagChunk[]> {
  const pieces = splitIntoChunks(doc.text);
  const chunks: RagChunk[] = [];

  for (let idx = 0; idx < pieces.length; idx++) {
    const piece = pieces[idx];
    const enriched = `${doc.title}\n\n${piece}`;
    const contentHash = await sha256Hex(
      `${doc.sourceType}:${doc.sourceId}:${doc.title}:${doc.url ?? ""}:${enriched}`,
    );
    chunks.push({
      sourceType: doc.sourceType,
      sourceId: doc.sourceId,
      title: doc.title,
      url: doc.url,
      chunkIndex: idx,
      content: enriched,
      contentHash,
      metadata: {
        ...(doc.metadata ?? {}),
        totalChunks: pieces.length,
      },
    });
  }

  return chunks;
}
