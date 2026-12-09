export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;
export const EMBEDDING_DIMENSIONS = 1024;
const MAX_AI_BATCH = 16;

export class AiQuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiQuotaExceededError";
  }
}

export function isAiQuotaError(err: unknown): boolean {
  if (err instanceof AiQuotaExceededError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("4006") ||
    msg.toLowerCase().includes("daily free allocation") ||
    msg.toLowerCase().includes("neurons") ||
    msg.toLowerCase().includes("rate limit")
  );
}

export async function embedTexts(ai: Ai, rawTexts: string[]): Promise<number[][]> {
  if (rawTexts.length === 0) return [];
  const cleaned = rawTexts.map((t) => t.trim());
  if (cleaned.some((t) => t.length === 0)) {
    throw new Error("Embedding input contains empty text");
  }

  const allVectors: number[][] = [];

  for (let i = 0; i < cleaned.length; i += MAX_AI_BATCH) {
    const batch = cleaned.slice(i, i + MAX_AI_BATCH);
    let result: unknown;
    try {
      result = await ai.run(EMBEDDING_MODEL, {
        text: batch,
        truncate_inputs: true,
      });
    } catch (err) {
      if (isAiQuotaError(err)) {
        throw new AiQuotaExceededError(
          err instanceof Error ? err.message : "Workers AI daily quota exceeded",
        );
      }
      throw err;
    }

    const data = (result as { data?: unknown })?.data;
    if (!Array.isArray(data) || data.length !== batch.length) {
      throw new Error(
        `Unexpected embedding batch length: expected ${batch.length}, got ${Array.isArray(data) ? data.length : "non-array"}`,
      );
    }

    for (const vec of data) {
      if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(
          `Unexpected embedding dimensions: expected ${EMBEDDING_DIMENSIONS}, got ${Array.isArray(vec) ? vec.length : "non-array"}`,
        );
      }
      for (const n of vec) {
        if (typeof n !== "number" || !Number.isFinite(n)) {
          throw new Error("Embedding vector contains non-finite value");
        }
      }
      allVectors.push(vec as number[]);
    }
  }

  return allVectors;
}
