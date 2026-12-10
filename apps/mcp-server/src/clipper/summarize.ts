import { logWarn } from "@cosense-mcp/shared";
import { isAiQuotaError } from "../search/embeddings.ts";

export const DEFAULT_SUMMARY_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";

interface OptionalSummaryEnv {
  CLIPPER_SUMMARY_MODEL?: string;
}

export interface SummarizeResult {
  summary: string | null;
  warning?: string;
}

function extractTextFromAiOutput(output: unknown): string | null {
  if (!output) return null;
  if (typeof output === "string") return output;
  if (typeof output === "object") {
    const obj = output as Record<string, unknown>;
    if (typeof obj.response === "string") return obj.response;
    if (Array.isArray(obj.choices)) {
      const first = obj.choices[0] as { message?: { content?: unknown } } | undefined;
      if (typeof first?.message?.content === "string") {
        return first.message.content;
      }
    }
  }
  return null;
}

function normalizeSummaryLines(raw: string): string | null {
  const lines = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/^[-*•・]\s+/, "")
        .replace(/^\d+\.\s+/, "")
        .replace(/\*\*(.+?)\*\*/g, "$1")
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^#+\s/.test(line))
    .slice(0, 4);

  if (lines.length === 0) return null;
  return lines.join("\n").slice(0, 800);
}

export async function summarizeClipContent(params: {
  ai: Ai;
  env: Env;
  title: string;
  url: string;
  sourceText: string;
}): Promise<SummarizeResult> {
  const source = params.sourceText.trim().slice(0, 3000);
  if (source.length < 20) {
    return {
      summary: null,
      warning: "要約に十分な本文・概要テキストがないため AI 要約をスキップしました",
    };
  }

  const configuredModel = (params.env as unknown as OptionalSummaryEnv).CLIPPER_SUMMARY_MODEL?.trim();
  const model = configuredModel || DEFAULT_SUMMARY_MODEL;

  try {
    const result = await params.ai.run(model as keyof AiModels, {
      messages: [
        {
          role: "system",
          content:
            "あなたはWeb記事クリッパーのアシスタントです。与えられた情報のみに基づき、日本語で簡潔な箇条書き2〜3行（各行100文字以内）で要点をまとめてください。見出しや前置き、Markdown記号は不要です。",
        },
        {
          role: "user",
          content: `タイトル: ${params.title}\nURL: ${params.url}\n内容:\n${source}`,
        },
      ],
      max_tokens: 240,
      temperature: 0.2,
    } as never);

    const text = extractTextFromAiOutput(result);
    const cleaned = text ? normalizeSummaryLines(text) : null;
    if (!cleaned) {
      return { summary: null, warning: "AI 要約の出力が空でした" };
    }
    return { summary: cleaned };
  } catch (err) {
    const warning = isAiQuotaError(err)
      ? "Workers AI の日次無料枠に達したため AI 要約をスキップしました"
      : "AI 要約の生成に失敗したためスキップしました";
    logWarn("clipper_summary_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { summary: null, warning };
  }
}
