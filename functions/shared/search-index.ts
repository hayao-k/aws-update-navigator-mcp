import { normalizeExplanation, type StoredExplanation } from './schema';

/**
 * S3 Vectors のインデックス設計。
 * - キー: 記事 ID（URL パス）
 * - 全文検索（BM25）: text_ja（日本語の解説、ja アナライザー）と text_en（英語の原題と本文、en アナライザー）
 * - フィルタ: services（文字列リスト）、postedAt（エポック秒）、explained（解説済みか）
 * - 表示用: title / title_ja / summary / url
 *
 * nonFilterableMetadataKeys はインデックス作成後に変更できないため、ここで定義したキーを infra と共有する。
 */
export const SEARCH_INDEX = {
  nonFilterableKeys: ['text_ja', 'text_en', 'title', 'title_ja', 'summary', 'url'],
  textSearch: [
    { metadataKey: 'text_ja', language: 'ja' },
    { metadataKey: 'text_en', language: 'en' },
  ],
} as const;

const EMBED_TEXT_MAX = 6_000;
const TEXT_EN_MAX = 20_000;

/** インデックスに入れる記事（DynamoDB の Updates アイテムの一部） */
export interface IndexableUpdate {
  id: string;
  url: string;
  title: string;
  postedAt: string;
  bodyText?: string;
  /** 新旧どちらの形式もありうる */
  explanation?: StoredExplanation;
}

export interface IndexDoc {
  key: string;
  /** 埋め込みの入力 */
  embedText: string;
  /** S3 Vectors は空の配列を受け付けないため、空の配列・空文字のフィールドは省く */
  metadata: {
    services?: string[];
    postedAt: number;
    explained: boolean;
    text_ja?: string;
    text_en?: string;
    title?: string;
    title_ja?: string;
    summary?: string;
    url?: string;
  };
}

function dropEmpty<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => !(v === '' || (Array.isArray(v) && v.length === 0) || v === undefined)),
  ) as T;
}

export function buildIndexDoc(u: IndexableUpdate): IndexDoc {
  const e = u.explanation ? normalizeExplanation(u.explanation) : undefined;
  const body = (u.bodyText ?? '').trim();
  const textJa = e
    ? [
        e.title_ja,
        e.summary,
        ...e.facts,
        ...e.use_cases.map((c) => `${c.use_case} ${c.who}`),
        e.caveats,
      ]
        .filter(Boolean)
        .join('\n')
    : '';
  const embedText = (
    e
      ? [u.title, e.title_ja, e.services.join(', '), e.summary, ...e.facts, ...e.use_cases.map((c) => c.use_case)]
      : [u.title, body]
  )
    .filter(Boolean)
    .join('\n')
    .slice(0, EMBED_TEXT_MAX);

  return {
    key: u.id,
    embedText,
    metadata: dropEmpty({
      // フィルタは完全一致なので、表記ゆれを避けるため解説の services をそのまま使う
      services: e?.services ?? [],
      postedAt: Math.floor(Date.parse(u.postedAt) / 1000),
      explained: !!e,
      text_ja: textJa,
      text_en: `${u.title}\n${body}`.slice(0, TEXT_EN_MAX),
      title: u.title,
      title_ja: e?.title_ja ?? '',
      summary: e?.summary ?? body.slice(0, 300),
      url: u.url,
    }),
  };
}

export interface SearchFilter {
  services?: string[];
  since?: string;
  until?: string;
  explainedOnly?: boolean;
}

/**
 * 日時の文字列をエポックミリ秒にする。日付だけ（YYYY-MM-DD）のときは日本時間の 1 日として扱い、
 * since はその日の 0:00 JST、until はその日の 23:59:59.999 JST にする。
 */
export function parseDateBound(s: string | undefined, bound: 'start' | 'end'): number {
  if (!s) return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const start = Date.parse(`${s}T00:00:00+09:00`);
    return bound === 'start' ? start : start + 86_400_000 - 1;
  }
  return Date.parse(s);
}

/** S3 Vectors のメタデータフィルタを組み立てる。条件がなければ undefined */
export function buildFilter(f: SearchFilter): Record<string, unknown> | undefined {
  const clauses: Record<string, unknown>[] = [];
  if (f.services?.length) clauses.push({ services: { $in: f.services } });
  const since = parseDateBound(f.since, 'start');
  const until = parseDateBound(f.until, 'end');
  if (Number.isFinite(since)) clauses.push({ postedAt: { $gte: Math.floor(since / 1000) } });
  if (Number.isFinite(until)) clauses.push({ postedAt: { $lte: Math.floor(until / 1000) } });
  if (f.explainedOnly) clauses.push({ explained: { $eq: true } });
  if (clauses.length === 0) return undefined;
  return clauses.length === 1 ? clauses[0] : { $and: clauses };
}
