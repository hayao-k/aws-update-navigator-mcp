import { XMLParser } from 'fast-xml-parser';

/**
 * AWS What's New の 1 記事。
 * `id` は URL パス（例: "2026/11/aws-quick-plugins-bundle-agents"）。
 * API の ID と RSS の guid は体系が異なるため、取得元に依存しない URL を重複排除キーにする。
 */
export interface WhatsNewItem {
  id: string;
  url: string;
  title: string;
  /** 記事上の掲載日時 (ISO 8601)。実際の公開より過去日付になることがある。 */
  postedAt: string;
  bodyText: string;
  tags: string[];
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

const BASE = 'https://aws.amazon.com';
const WHATS_NEW_PREFIX = '/about-aws/whats-new/';
const API_URL = `${BASE}/api/dirs/items/search`;
const RSS_URL = `${BASE}/about-aws/whats-new/recent/feed/`;
const USER_AGENT = 'aws-update-navigator-mcp (+https://github.com/hayao-k/aws-update-navigator-mcp)';
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/** URL または パスから記事 ID（whats-new 以下のパス、末尾スラッシュなし）を得る。対象外なら undefined。 */
export function toItemId(urlOrPath: string): string | undefined {
  let path: string;
  try {
    path = new URL(urlOrPath, BASE).pathname;
  } catch {
    return undefined;
  }
  if (!path.startsWith(WHATS_NEW_PREFIX)) return undefined;
  const id = path.slice(WHATS_NEW_PREFIX.length).replace(/\/+$/, '');
  // 形式: YYYY/M[M]/slug[/more]。実データには "2026/1/foo"（月が 1 桁）や
  // "2026/11/aws-marketplace/foo"（階層あり）もあるため緩めに受け付ける。URL として有効なまま ID にする。
  return /^\d{4}\/\d{1,2}\/[\w.-]+(\/[\w.-]+)*$/.test(id) ? id : undefined;
}

export function toItemUrl(id: string): string {
  return `${BASE}${WHATS_NEW_PREFIX}${id}/`;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  ndash: '–', mdash: '—', hellip: '…', trade: '™', reg: '®', copy: '©',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** What's New 本文 HTML をプレーンテキストに変換する（リンク先 URL は括弧書きで残す）。 */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
      .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) => {
        const abs = href.startsWith('/') ? `${BASE}${href}` : href;
        return `${text} (${abs})`;
      })
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li[^>]*>/gi, '\n- ')
      .replace(/<\/(p|div|h[1-6]|ul|ol|table|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface ApiResponse {
  items?: Array<{
    item: {
      additionalFields?: {
        headline?: string;
        headlineUrl?: string;
        postBody?: string;
        postDateTime?: string;
      };
    };
    tags?: Array<{ id?: string }>;
  }>;
}

export interface ApiPage {
  items: WhatsNewItem[];
  /** API が返した件数（変換できずに除外したものも含む）。ページングの終了判定に使う。 */
  rawCount: number;
  /** ページ内で最も古い postDateTime（除外したものも含む） */
  oldestPostedAt?: string;
  /** 変換できずに除外した記事（ログ出力用） */
  rejected: Array<{ headline?: string; headlineUrl?: string; postDateTime?: string }>;
}

export function parseApiPage(json: string): ApiPage {
  const data = JSON.parse(json) as ApiResponse;
  const entries = data.items ?? [];
  const out: WhatsNewItem[] = [];
  const rejected: ApiPage['rejected'] = [];
  let oldest: number | undefined;
  for (const entry of entries) {
    const f = entry.item.additionalFields ?? {};
    const t = f.postDateTime ? Date.parse(f.postDateTime) : NaN;
    if (Number.isFinite(t)) oldest = oldest === undefined ? t : Math.min(oldest, t);
    const id = f.headlineUrl ? toItemId(f.headlineUrl) : undefined;
    if (!id || !f.headline || !Number.isFinite(t)) {
      rejected.push({ headline: f.headline, headlineUrl: f.headlineUrl, postDateTime: f.postDateTime });
      continue;
    }
    out.push({
      id,
      url: toItemUrl(id),
      title: decodeEntities(f.headline).trim(),
      postedAt: new Date(t).toISOString(),
      bodyText: htmlToText(f.postBody ?? ''),
      tags: (entry.tags ?? [])
        .map((tag) => tag.id?.replace(/^whats-new-v2#/, ''))
        .filter((tag): tag is string => !!tag && !tag.startsWith('year#')),
    });
  }
  return {
    items: out,
    rawCount: entries.length,
    oldestPostedAt: oldest === undefined ? undefined : new Date(oldest).toISOString(),
    rejected,
  };
}

export function parseApiResponse(json: string): WhatsNewItem[] {
  return parseApiPage(json).items;
}

export function parseRss(xml: string): WhatsNewItem[] {
  const parser = new XMLParser({ ignoreAttributes: true, processEntities: true, parseTagValue: false });
  const doc = parser.parse(xml) as {
    rss?: { channel?: { item?: unknown } };
  };
  const raw = doc.rss?.channel?.item;
  const items = (Array.isArray(raw) ? raw : raw ? [raw] : []) as Array<{
    title?: string; link?: string; description?: string; pubDate?: string; category?: string | string[];
  }>;
  const out: WhatsNewItem[] = [];
  for (const it of items) {
    const id = it.link ? toItemId(it.link.trim()) : undefined;
    const posted = it.pubDate ? new Date(it.pubDate) : undefined;
    if (!id || !it.title || !posted || Number.isNaN(posted.getTime())) continue;
    const categories = Array.isArray(it.category) ? it.category : it.category ? [it.category] : [];
    out.push({
      id,
      url: toItemUrl(id),
      title: decodeEntities(String(it.title)).trim(),
      postedAt: posted.toISOString(),
      bodyText: htmlToText(String(it.description ?? '')),
      tags: categories.flatMap((c) => String(c).split(',')).map((c) => c.trim()).filter(Boolean),
    });
  }
  return out;
}

class HttpError extends Error {
  constructor(readonly status: number, url: string) {
    super(`GET ${url} failed: HTTP ${status}`);
  }
}

const RETRY_DELAYS_MS = [1_000, 3_000];

/** 接続エラー・429・5xx は少し待って再試行する（最大 3 回）。4xx はすぐ失敗にする。 */
export async function getText(
  fetchImpl: FetchLike,
  url: string,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT, Accept: '*/*' } });
      if (!res.ok) throw new HttpError(res.status, url);
      return await res.text();
    } catch (err) {
      const retryable = !(err instanceof HttpError) || err.status === 429 || err.status >= 500;
      if (!retryable || attempt >= RETRY_DELAYS_MS.length) throw err;
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
}

/**
 * What's New API から `since` 以降（postDateTime 基準）の記事を新しい順に取得する。
 * 最大 MAX_PAGES × PAGE_SIZE 件（2026-11 時点でおよそ 3 か月分）。
 */
export async function fetchFromApi(
  since: Date,
  fetchImpl: FetchLike = fetch,
  log: (msg: string, extra?: unknown) => void = () => {},
): Promise<WhatsNewItem[]> {
  const out: WhatsNewItem[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const qs = new URLSearchParams({
      'item.directoryId': 'whats-new-v2',
      sort_by: 'item.additionalFields.postDateTime',
      sort_order: 'desc',
      size: String(PAGE_SIZE),
      page: String(page),
      'item.locale': 'en_US',
    });
    const pageData = parseApiPage(await getText(fetchImpl, `${API_URL}?${qs}`));
    for (const r of pageData.rejected) {
      if (r.postDateTime && Date.parse(r.postDateTime) >= since.getTime()) {
        log('Skipped What\'s New item with unexpected format', r);
      }
    }
    out.push(...pageData.items.filter((i) => new Date(i.postedAt) >= since));
    // 変換後ではなく API が返した生の件数・日時で判定する（除外があっても途中で打ち切らない）
    const oldest = pageData.oldestPostedAt;
    if (pageData.rawCount < PAGE_SIZE || !oldest || new Date(oldest) < since) break;
  }
  return out;
}

export async function fetchFromRss(since: Date, fetchImpl: FetchLike = fetch): Promise<WhatsNewItem[]> {
  return parseRss(await getText(fetchImpl, RSS_URL)).filter((i) => new Date(i.postedAt) >= since);
}

/** API を優先し、失敗したら RSS にフォールバックする。重複 ID は除去する。 */
export async function fetchUpdates(
  since: Date,
  fetchImpl: FetchLike = fetch,
  log: (msg: string, extra?: unknown) => void = () => {},
): Promise<{ source: 'api' | 'rss'; items: WhatsNewItem[] }> {
  let source: 'api' | 'rss' = 'api';
  let items: WhatsNewItem[];
  try {
    items = await fetchFromApi(since, fetchImpl, log);
  } catch (err) {
    log('What\'s New API failed; falling back to RSS', { error: String(err) });
    source = 'rss';
    items = await fetchFromRss(since, fetchImpl);
  }
  const seen = new Set<string>();
  return { source, items: items.filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true))) };
}
