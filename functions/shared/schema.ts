import { z } from 'zod';

/**
 * harness が返す解説 JSON（2026-11-23 以降の形式）。infra/prompts/explainer.md の出力仕様と一致させること。
 * 記事からわかる事実（facts）と、そこから推測したユースケース（use_cases）を分けて持つ。
 */
export const ExplanationSchema = z.object({
  title_ja: z.string().min(1),
  services: z.array(z.string().min(1)).min(1),
  summary: z.string().min(1),
  /** 記事（と確認したドキュメント）に書かれている事実。推測を混ぜない */
  facts: z.array(z.string().min(1)).min(1).max(8),
  /** 事実から推測した「何ができるようになったか」。事実の言い換えにしない */
  use_cases: z
    .array(z.object({ use_case: z.string().min(1), who: z.string().min(1) }))
    .min(1)
    .max(3),
  /** プレビュー・リージョン限定など、特に注意すべき点（なければ空文字） */
  caveats: z.string().default(''),
  related_updates: z.array(z.string()).default([]),
  confidence: z.enum(['high', 'medium', 'low']),
});

export type Explanation = z.infer<typeof ExplanationSchema>;

/** 2026-11-22〜23 に保存した旧形式（what_changed と、根拠つきの hypotheses を持つ） */
export interface LegacyExplanation {
  title_ja: string;
  services: string[];
  summary: string;
  what_changed: string;
  hypotheses: Array<{ use_case: string; who: string; rationale?: string }>;
  caveats?: string;
  related_updates?: string[];
  confidence: 'high' | 'medium' | 'low';
}

/** DynamoDB に保存されている解説（新旧どちらの形式もありうる） */
export type StoredExplanation = Explanation | LegacyExplanation;

/** 表示・検索用に、新旧どちらの形式も新形式の形にそろえる */
export function normalizeExplanation(e: StoredExplanation): Explanation {
  if ('facts' in e && Array.isArray(e.facts)) return e;
  const legacy = e as LegacyExplanation;
  return {
    title_ja: legacy.title_ja,
    services: legacy.services,
    summary: legacy.summary,
    facts: [legacy.what_changed],
    use_cases: legacy.hypotheses.map((h) => ({ use_case: h.use_case, who: h.who })),
    caveats: legacy.caveats ?? '',
    related_updates: legacy.related_updates ?? [],
    confidence: legacy.confidence,
  };
}

export class InvalidExplanationError extends Error {
  override name = 'InvalidExplanation';
}

/**
 * モデル出力から JSON オブジェクトを取り出して検証する。
 * コードフェンスや前後の地の文が混ざっても、最初の `{` から最後の `}` までを対象にする。
 */
export function parseExplanation(text: string): Explanation {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new InvalidExplanationError(`No JSON object found in model output: ${text.slice(0, 200)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    throw new InvalidExplanationError(`Model output is not valid JSON: ${String(err)}`);
  }
  const result = ExplanationSchema.safeParse(raw);
  if (!result.success) {
    throw new InvalidExplanationError(`Explanation schema mismatch: ${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/** Step Functions の InvokeHarness 結果（PascalCase）から最終メッセージのテキストを取り出す。 */
export interface HarnessTaskResult {
  Output?: { Message?: { Role?: string; Content?: Array<{ Text?: string }> } };
  StopReason?: string;
  Usage?: { InputTokens?: number; OutputTokens?: number; TotalTokens?: number };
  Metrics?: { LatencyMs?: number };
}

export function harnessText(result: HarnessTaskResult): string {
  return (result.Output?.Message?.Content ?? [])
    .map((c) => c.Text ?? '')
    .join('')
    .trim();
}
