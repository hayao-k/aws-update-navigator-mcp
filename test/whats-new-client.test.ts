import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  fetchFromApi,
  fetchUpdates,
  getText,
  htmlToText,
  parseApiResponse,
  parseRss,
  toItemId,
  type FetchLike,
} from '../functions/shared/whats-new-client';

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf-8');

const respond = (body: string, status = 200) => ({ ok: status < 400, status, text: async () => body });

describe('toItemId', () => {
  it('URL・パスの両方から ID を作り、末尾スラッシュの有無で揺れない', () => {
    expect(toItemId('https://aws.amazon.com/about-aws/whats-new/2026/11/foo-bar/')).toBe('2026/11/foo-bar');
    expect(toItemId('/about-aws/whats-new/2026/11/foo-bar')).toBe('2026/11/foo-bar');
  });

  it('実データにある変則的な URL（月が 1 桁・階層あり）も受け付ける', () => {
    expect(toItemId('/about-aws/whats-new/2026/1/sagemaker-jumpstart-model-leaderboard/')).toBe(
      '2026/1/sagemaker-jumpstart-model-leaderboard',
    );
    expect(toItemId('/about-aws/whats-new/2026/11/aws-marketplace/aws-marketplace-agent-mode-expansion')).toBe(
      '2026/11/aws-marketplace/aws-marketplace-agent-mode-expansion',
    );
  });

  it('記事以外の URL は弾く', () => {
    expect(toItemId('https://aws.amazon.com/about-aws/whats-new/recent/')).toBeUndefined();
    expect(toItemId('https://aws.amazon.com/blogs/aws/foo/')).toBeUndefined();
  });
});

describe('htmlToText', () => {
  it('段落・リスト・リンクをテキスト化し、エンティティを復元する', () => {
    const html =
      '<p>Hello&nbsp;<a href="/ec2/">Amazon EC2</a> &amp; more.</p><ul><li>One</li><li>Two</li></ul><p>It&#8217;s done</p>';
    expect(htmlToText(html)).toBe(
      'Hello Amazon EC2 (https://aws.amazon.com/ec2/) & more.\n\n- One\n- Two\nIt’s done',
    );
  });
});

describe('parseApiResponse', () => {
  it('実際の API レスポンスを WhatsNewItem に変換する', () => {
    const items = parseApiResponse(fixture('whats-new-api.json'));
    expect(items).toHaveLength(3);
    const [first] = items;
    expect(first.id).toBe('2026/11/aws-quick-plugins-bundle-agents-skills-connectors-flows');
    expect(first.url).toBe(
      'https://aws.amazon.com/about-aws/whats-new/2026/11/aws-quick-plugins-bundle-agents-skills-connectors-flows/',
    );
    expect(first.postedAt).toBe('2026-11-21T02:58:00.000Z');
    expect(first.bodyText).toContain('AWS Quick now supports plugins');
    expect(first.bodyText).not.toMatch(/<\/?p>/);
    expect(first.tags).toContain('general-products#aiml');
    expect(first.tags.some((t) => t.startsWith('year#'))).toBe(false);
    // headlineUrl に末尾スラッシュがない記事も正規化される
    expect(items[1].id).toBe('2026/11/amazon-cloudwatch-omni-microsoft-azure');
  });
});

describe('parseRss', () => {
  it('RSS から同じ ID 体系で記事を取り出す（チャンネルのリンクは除外）', () => {
    const items = parseRss(fixture('whats-new-rss.xml'));
    expect(items.length).toBe(3);
    expect(items[0].id).toBe('2026/11/aws-quick-plugins-bundle-agents-skills-connectors-flows');
    expect(items[0].tags).toContain('general:products/aiml');
    expect(items[0].bodyText).toContain('AWS Quick now supports plugins');
  });
});

describe('fetchFromApi', () => {
  const page = (dates: string[]) =>
    JSON.stringify({
      items: dates.map((d, i) => ({
        item: {
          additionalFields: {
            headline: `T${d}${i}`,
            headlineUrl: `/about-aws/whats-new/2026/11/item-${d.replace(/\W/g, '')}-${i}/`,
            postBody: '<p>x</p>',
            postDateTime: d,
          },
        },
      })),
    });

  it('変換できない記事が混ざっても、ページングを途中で打ち切らない', async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    const firstPage = JSON.parse(page(Array.from({ length: 100 }, () => '2026-11-21T00:00:00Z')));
    firstPage.items[0].item.additionalFields.headlineUrl = 'https://example.com/not-whats-new';
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      const p = new URL(url).searchParams.get('page');
      return respond(p === '0' ? JSON.stringify(firstPage) : page(['2026-11-19T00:00:00Z']));
    };
    const items = await fetchFromApi(new Date('2026-11-20T00:00:00Z'), fetchImpl, (m) => logs.push(m));
    expect(calls).toHaveLength(2);
    expect(items).toHaveLength(99);
    expect(logs).toEqual(["Skipped What's New item with unexpected format"]);
  });

  it('since より古い記事が出たページで打ち切り、since 以降だけ返す', async () => {
    const calls: string[] = [];
    const full = Array.from({ length: 100 }, () => '2026-11-21T00:00:00Z');
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      const p = new URL(url).searchParams.get('page');
      return respond(p === '0' ? page(full) : page(['2026-11-20T12:00:00Z', '2026-11-19T00:00:00Z']));
    };
    const items = await fetchFromApi(new Date('2026-11-20T00:00:00Z'), fetchImpl);
    expect(calls).toHaveLength(2);
    expect(items).toHaveLength(101);
  });
});

describe('fetchUpdates', () => {
  it('API が失敗したら RSS にフォールバックする', async () => {
    const fetchImpl: FetchLike = async (url) =>
      url.includes('/api/') ? respond('error', 503) : respond(fixture('whats-new-rss.xml'));
    const res = await fetchUpdates(new Date('2026-01-01T00:00:00Z'), fetchImpl);
    expect(res.source).toBe('rss');
    expect(res.items.length).toBe(3);
  });
});

describe('getText', () => {
  const noSleep = async () => {};

  it('接続エラーや 5xx は再試行し、成功したら本文を返す', async () => {
    let n = 0;
    const fetchImpl: FetchLike = async () => {
      n++;
      if (n === 1) throw new TypeError('fetch failed');
      if (n === 2) return respond('busy', 503);
      return respond('ok');
    };
    await expect(getText(fetchImpl, 'https://example.com', noSleep)).resolves.toBe('ok');
    expect(n).toBe(3);
  });

  it('4xx（429 以外）は再試行せずに失敗する', async () => {
    let n = 0;
    const fetchImpl: FetchLike = async () => (n++, respond('nope', 404));
    await expect(getText(fetchImpl, 'https://example.com', noSleep)).rejects.toThrow(/HTTP 404/);
    expect(n).toBe(1);
  });

  it('3 回失敗したら諦める', async () => {
    let n = 0;
    const fetchImpl: FetchLike = async () => (n++, respond('busy', 429));
    await expect(getText(fetchImpl, 'https://example.com', noSleep)).rejects.toThrow(/HTTP 429/);
    expect(n).toBe(3);
  });
});
