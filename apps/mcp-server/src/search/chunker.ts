export const MAX_CHUNK_CHARS = 1600;
export const CHUNK_OVERLAP_CHARS = 150;
export const MAX_CHUNKS_PER_PAGE = 4;

export interface PageChunk {
  chunkIndex: number;
  text: string;
  snippet: string;
}

export interface ChunkResult {
  chunks: PageChunk[];
  truncated: boolean;
}

export function buildVectorId(pageId: string, gen: number, chunkIndex: number): string {
  return `${pageId}:${gen}:${chunkIndex}`;
}

export function buildGenerationVectorIds(pageId: string, gen: number): string[] {
  const ids: string[] = [];
  for (let i = 0; i < MAX_CHUNKS_PER_PAGE; i++) {
    ids.push(buildVectorId(pageId, gen, i));
  }
  return ids;
}

/**
 * Splits Cosense page text into line-aware overlapping chunks with a hard cap of MAX_CHUNKS_PER_PAGE.
 */
export function chunkPageContent(title: string, lines: string[]): ChunkResult {
  const header = `タイトル: ${title}\n`;
  const maxBodyPerChunk = Math.max(200, MAX_CHUNK_CHARS - header.length);

  // Drop duplicated first line if it matches the title
  const bodyLines = lines.length > 0 && lines[0] === title ? lines.slice(1) : lines;
  const normalizedBody = bodyLines
    .map((line) => line.replace(/\r/g, ""))
    .join("\n")
    .trim();

  if (normalizedBody.length === 0) {
    return {
      chunks: [
        {
          chunkIndex: 0,
          text: header.trim(),
          snippet: title.slice(0, 240),
        },
      ],
      truncated: false,
    };
  }

  const chunks: PageChunk[] = [];
  let cursor = 0;
  let truncated = false;

  while (cursor < normalizedBody.length && chunks.length < MAX_CHUNKS_PER_PAGE) {
    let end = Math.min(normalizedBody.length, cursor + maxBodyPerChunk);
    if (end < normalizedBody.length) {
      const lastNewline = normalizedBody.lastIndexOf("\n", end);
      if (lastNewline > cursor + Math.floor(maxBodyPerChunk * 0.5)) {
        end = lastNewline;
      }
    }

    const slice = normalizedBody.slice(cursor, end).trim();
    if (slice.length > 0) {
      chunks.push({
        chunkIndex: chunks.length,
        text: `${header}${slice}`,
        snippet: slice.replace(/\s+/g, " ").slice(0, 240),
      });
    }

    if (end >= normalizedBody.length) {
      cursor = normalizedBody.length;
      break;
    }

    const nextCursor = Math.max(cursor + 1, end - CHUNK_OVERLAP_CHARS);
    cursor = nextCursor;
  }

  if (cursor < normalizedBody.length) {
    truncated = true;
  }

  return { chunks, truncated };
}
