import { describe, expect, it } from 'vitest';
import { embed, EMBEDDING_DIMENSION, type InvokeModel } from '../functions/shared/embedding';
import { indexUpdates, IndexingError } from '../functions/shared/indexer';
import { buildFilter, buildIndexDoc, parseDateBound, SEARCH_INDEX } from '../functions/shared/search-index';
import { getUpdate, listRecent, resolveToolName, runTool, searchUpdates, type ToolsDeps } from '../functions/archive-tools/index';

const explanation = {
  title_ja: 'Amazon CloudWatch Omni が Azure に対応',
  services: ['Amazon CloudWatch'],
  summary: '概要です。',
  facts: ['Azure のログを CloudWatch に取り込めます。'],
  use_cases: [{ use_case: 'マルチクラウド監視', who: 'SRE' }],
  caveats: '東京リージョン対応',
  related_updates: [],
  confidence: 'medium' as const,
};

/** 呼ばれたテキスト数ぶん、決まったベクトルを返す埋め込みのモック */
const fakeEmbedding = (calls: any[] = []): InvokeModel => async (body) => {
  const req = JSON.parse(body);
  calls.push(req);
  return JSON.stringify({ embeddings: { float: req.texts.map(() => Array(EMBEDDING_DIMENSION).fill(0.1)) } });
};

describe('search-index', () => {
  it('解説済みの記事は日本語の解説と英語の原文の両方を全文検索の対象にする', () => {
    const d = buildIndexDoc({
      id: '2026/11/foo',
      url: 'https://aws.amazon.com/about-aws/whats-new/2026/11/foo/',
      title: 'Amazon CloudWatch Omni now supports Azure',
      postedAt: '2026-11-21T01:10:00.000Z',
      bodyText: 'Body text in English',
      explanation,
    });
    expect(d.key).toBe('2026/11/foo');
    expect(d.metadata).toMatchObject({
      services: ['Amazon CloudWatch'],
      postedAt: Math.floor(Date.parse('2026-11-21T01:10:00Z') / 1000),
      explained: true,
      title_ja: 'Amazon CloudWatch Omni が Azure に対応',
      summary: '概要です。',
    });
    expect(d.metadata.text_ja).toContain('マルチクラウド監視');
    expect(d.metadata.text_en).toContain('Body text in English');
    expect(d.embedText).toContain('Amazon CloudWatch Omni now supports Azure');
  });

  it('旧形式の解説も事実・ユースケースを全文検索の対象にする', () => {
    const d = buildIndexDoc({
      id: 'x', url: 'u', title: 'T', postedAt: '2026-11-01T00:00:00Z',
      explanation: { title_ja: 't', services: ['AWS Quick'], summary: 's', what_changed: '旧形式の変更点', hypotheses: [{ use_case: '旧ユースケース', who: 'w', rationale: '旧形式の根拠' }], confidence: 'low' },
    });
    expect(d.metadata.text_ja).toContain('旧形式の変更点');
    expect(d.metadata.text_ja).toContain('旧ユースケース');
    expect(d.metadata.text_ja).not.toContain('旧形式の根拠');
  });

  it('未解説の記事は英語の原文で登録する', () => {
    const d = buildIndexDoc({ id: 'x', url: 'u', title: 'Title', postedAt: '2026-11-01T00:00:00Z', bodyText: 'Body' });
    expect(d.metadata).toMatchObject({ explained: false, summary: 'Body' });
    // S3 Vectors は空の配列を受け付けないため、空のフィールドは省く
    expect(d.metadata).not.toHaveProperty('services');
    expect(d.metadata).not.toHaveProperty('text_ja');
    expect(d.metadata).not.toHaveProperty('title_ja');
    expect(d.embedText).toBe('Title\nBody');
  });

  it('メタデータのキーはインデックス定義（非フィルタ・全文検索）と一致する', () => {
    const d = buildIndexDoc({ id: 'x', url: 'u', title: 'T', postedAt: '2026-11-01T00:00:00Z', bodyText: 'B', explanation });
    for (const k of SEARCH_INDEX.nonFilterableKeys) expect(d.metadata).toHaveProperty(k);
    for (const t of SEARCH_INDEX.textSearch) expect(SEARCH_INDEX.nonFilterableKeys).toContain(t.metadataKey);
  });

  it('日付だけの指定は日本時間の 1 日として扱う', () => {
    expect(new Date(parseDateBound('2026-11-20', 'start')).toISOString()).toBe('2026-11-19T15:00:00.000Z');
    expect(new Date(parseDateBound('2026-11-20', 'end')).toISOString()).toBe('2026-11-20T14:59:59.999Z');
    expect(new Date(parseDateBound('2026-11-20T03:00:00Z', 'end')).toISOString()).toBe('2026-11-20T03:00:00.000Z');
  });

  it('フィルタを組み立てる（条件がなければ undefined）', () => {
    expect(buildFilter({})).toBeUndefined();
    expect(buildFilter({ services: ['AWS Lambda'] })).toEqual({ services: { $in: ['AWS Lambda'] } });
    expect(buildFilter({ services: ['AWS Lambda'], since: '2026-11-20' })).toEqual({
      $and: [{ services: { $in: ['AWS Lambda'] } }, { postedAt: { $gte: Math.floor(Date.parse('2026-11-19T15:00:00Z') / 1000) } }],
    });
  });
});

describe('embedding / indexer', () => {
  it('96 件ずつに分けて埋め込む', async () => {
    const calls: any[] = [];
    const out = await embed(Array(200).fill('t'), 'search_document', fakeEmbedding(calls));
    expect(out).toHaveLength(200);
    expect(calls.map((c) => c.texts.length)).toEqual([96, 96, 8]);
    expect(calls[0]).toMatchObject({ input_type: 'search_document', output_dimension: 1024 });
  });

  it('埋め込みや書き込みに失敗したら IndexingError を投げる', async () => {
    const deps = {
      vectorBucketName: 'b',
      indexName: 'i',
      sendVectors: (async () => {
        throw new Error('boom');
      }) as any,
      invokeEmbedding: fakeEmbedding(),
    };
    await expect(indexUpdates([{ id: 'x', url: 'u', title: 'T', postedAt: '2026-11-01T00:00:00Z' }], deps)).rejects.toBeInstanceOf(IndexingError);
  });

  it('PutVectors にキー・ベクトル・メタデータを渡す', async () => {
    const sent: any[] = [];
    const n = await indexUpdates([{ id: 'x', url: 'u', title: 'T', postedAt: '2026-11-01T00:00:00Z', explanation }], {
      vectorBucketName: 'b',
      indexName: 'i',
      sendVectors: (async (cmd: any) => void sent.push(cmd.input)) as any,
      invokeEmbedding: fakeEmbedding(),
    });
    expect(n).toBe(1);
    expect(sent[0]).toMatchObject({ vectorBucketName: 'b', indexName: 'i', vectors: [{ key: 'x', metadata: { explained: true } }] });
    expect(sent[0].vectors[0].data.float32).toHaveLength(EMBEDDING_DIMENSION);
  });
});

describe('archive-tools', () => {
  it('Gateway のツール名からターゲット名の接頭辞を外す', () => {
    expect(resolveToolName('archive___search_updates')).toBe('search_updates');
    expect(resolveToolName('get_update')).toBe('get_update');
    expect(resolveToolName('archive___drop_table')).toBeUndefined();
  });

  const deps = (over: Partial<ToolsDeps> = {}): ToolsDeps => ({
    tableName: 't',
    vectorBucketName: 'b',
    indexName: 'i',
    sendDdb: (async () => ({})) as any,
    sendVectors: (async () => ({ vectors: [] })) as any,
    invokeEmbedding: fakeEmbedding(),
    ...over,
  });

  it('search_updates はベクトルとキーワードの両方で検索し、結果を整形する', async () => {
    let input: any;
    const res = await searchUpdates(
      { query: 'Azure 監視', services: ['Amazon CloudWatch'], limit: 5 },
      deps({
        sendVectors: (async (cmd: any) => {
          input = cmd.input;
          return {
            vectors: [{ key: '2026/11/foo', metadata: { url: 'u', title: 'T', title_ja: 'タイトル', postedAt: 1795000000, services: ['Amazon CloudWatch'], summary: 's', explained: true } }],
          };
        }) as any,
      }),
    );
    expect(input.queryTexts).toEqual([
      { metadataKey: 'text_ja', text: 'Azure 監視' },
      { metadataKey: 'text_en', text: 'Azure 監視' },
    ]);
    expect(input.queryVector.float32).toHaveLength(EMBEDDING_DIMENSION);
    expect(input).toMatchObject({ topK: 5, returnMetadata: true, filter: { services: { $in: ['Amazon CloudWatch'] } } });
    expect(res.results[0]).toMatchObject({ id: '2026/11/foo', title_ja: 'タイトル', postedAt: new Date(1795000000 * 1000).toISOString() });
  });

  it('入力エラーは例外ではなく error として返す', async () => {
    await expect(runTool('search_updates', {}, deps())).resolves.toEqual({ error: 'query is required' });
    await expect(runTool('get_update', {}, deps())).resolves.toMatchObject({ error: expect.stringContaining('id') });
  });

  it('get_update は URL でも引け、未解説なら原文を返す', async () => {
    let key: any;
    const res = await getUpdate(
      { id: 'https://aws.amazon.com/about-aws/whats-new/2026/11/foo/' },
      deps({
        sendDdb: (async (cmd: any) => {
          key = cmd.input.Key;
          return { Item: { id: '2026/11/foo', url: 'u', title: 'T', postedAt: 'p', status: 'SEEDED', bodyText: 'Body' } };
        }) as any,
      }),
    );
    expect(key).toEqual({ id: '2026/11/foo' });
    expect(res).toMatchObject({ found: true, status: 'SEEDED', bodyText: 'Body' });
    expect(res).not.toHaveProperty('explanation');
  });

  it('list_recent は EXPLAINED と POSTED を新しい順にまとめ、サービスを部分一致で絞る', async () => {
    const rows: Record<string, any> = {
      a: { id: 'a', postedAt: '2026-11-20T00:00:00Z', services: ['AWS Lambda'], title: 'A', explanation: { title_ja: 'あ', summary: 's' } },
      b: { id: 'b', postedAt: '2026-11-21T00:00:00Z', services: ['Amazon EC2'], title: 'B', explanation: { title_ja: 'い', summary: 's' } },
      c: { id: 'c', postedAt: '2026-11-22T00:00:00Z', services: ['AWS Lambda', 'Amazon S3'], title: 'C', explanation: { title_ja: 'う', summary: 's' } },
    };
    const sendDdb = (async (cmd: any) => {
      if (cmd.constructor.name === 'QueryCommand') {
        const s = cmd.input.ExpressionAttributeValues[':s'];
        return { Items: (s === 'EXPLAINED' ? [rows.a] : [rows.b, rows.c]).map((r) => ({ id: r.id, postedAt: r.postedAt })) };
      }
      return { Responses: { t: cmd.input.RequestItems.t.Keys.map((k: any) => rows[k.id]) } };
    }) as any;
    const all = await listRecent({ days: 7 }, deps({ sendDdb, now: () => new Date('2026-11-23T00:00:00Z') }));
    expect(all.items.map((i) => i.id)).toEqual(['c', 'b', 'a']);
    const lambda = await listRecent({ service: 'lambda' }, deps({ sendDdb, now: () => new Date('2026-11-23T00:00:00Z') }));
    expect(lambda.items.map((i) => i.id)).toEqual(['c', 'a']);
    expect(lambda.total).toBe(2);
    expect(lambda).not.toHaveProperty('next_token');
  });

  describe('list_recent の期間指定とページ分割', () => {
    /** status ごとに行を持ち、Query のキー条件（since / until）を再現するモック */
    const table = (rows: Array<{ id: string; postedAt: string; status: string; services?: string[] }>) => {
      const queries: any[] = [];
      const sendDdb = (async (cmd: any) => {
        if (cmd.constructor.name === 'QueryCommand') {
          queries.push(cmd.input);
          const v = cmd.input.ExpressionAttributeValues;
          return {
            Items: rows
              .filter((r) => r.status === v[':s'] && r.postedAt >= v[':since'] && (!v[':until'] || r.postedAt <= v[':until']))
              .map((r) => ({ id: r.id, postedAt: r.postedAt })),
          };
        }
        const keys = cmd.input.RequestItems.t.Keys as Array<{ id: string }>;
        return {
          Responses: {
            t: keys.map((k) => {
              const r = rows.find((x) => x.id === k.id)!;
              return { ...r, title: r.id.toUpperCase(), explanation: { title_ja: r.id, summary: 's' } };
            }),
          },
        };
      }) as any;
      return { sendDdb, queries };
    };
    const now = () => new Date('2026-12-10T00:00:00Z');

    it('until を指定すると BETWEEN で期間を絞り、日付だけの値は JST の 1 日として扱う', async () => {
      const t = table([
        { id: 'before', postedAt: '2026-11-27T14:59:59.000Z', status: 'POSTED' },
        { id: 'first', postedAt: '2026-11-27T15:00:00.000Z', status: 'POSTED' },
        { id: 'last', postedAt: '2026-12-06T14:59:59.000Z', status: 'EXPLAINED' },
        { id: 'after', postedAt: '2026-12-06T15:00:00.000Z', status: 'POSTED' },
      ]);
      const res = await listRecent({ since: '2026-11-28', until: '2026-12-06' }, deps({ sendDdb: t.sendDdb, now }));
      expect(t.queries[0].KeyConditionExpression).toContain('BETWEEN :since AND :until');
      expect(res).toMatchObject({ since: '2026-11-27T15:00:00.000Z', until: '2026-12-06T14:59:59.999Z', total: 2 });
      expect(res.items.map((i) => i.id)).toEqual(['last', 'first']);
    });

    it('since を省略して until を指定すると、until から days 日さかのぼる', async () => {
      const t = table([{ id: 'x', postedAt: '2026-12-01T00:00:00.000Z', status: 'POSTED' }]);
      const res = await listRecent({ until: '2026-12-02T00:00:00Z', days: 3 }, deps({ sendDdb: t.sendDdb, now }));
      expect(res.since).toBe('2026-11-29T00:00:00.000Z');
      expect(res.total).toBe(1);
    });

    it('total は limit に関係なく期間内の件数を返し、next_token で続きを重複なく取れる', async () => {
      const rows = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ id, postedAt: `2026-12-0${i + 1}T00:00:00.000Z`, status: 'POSTED' }));
      const t = table(rows);
      const d = deps({ sendDdb: t.sendDdb, now });
      const p1 = await listRecent({ since: '2026-12-01', limit: 2 }, d);
      expect(p1).toMatchObject({ total: 5, count: 2 });
      expect(p1.items.map((i) => i.id)).toEqual(['e', 'd']);
      // ページの合間に新しい記事が増えても、続きはずれない
      rows.push({ id: 'f', postedAt: '2026-12-08T00:00:00.000Z', status: 'POSTED' });
      const p2 = await listRecent({ since: '2026-12-01', limit: 2, next_token: p1.next_token }, d);
      expect(p2.items.map((i) => i.id)).toEqual(['c', 'b']);
      const p3 = await listRecent({ since: '2026-12-01', limit: 2, next_token: p2.next_token }, d);
      expect(p3.items.map((i) => i.id)).toEqual(['a']);
      expect(p3).not.toHaveProperty('next_token');
    });

    it('サービスで絞ったときの total は絞り込み後の件数', async () => {
      const t = table([
        { id: 'l1', postedAt: '2026-12-01T00:00:00.000Z', status: 'POSTED', services: ['AWS Lambda'] },
        { id: 'e1', postedAt: '2026-12-02T00:00:00.000Z', status: 'POSTED', services: ['Amazon EC2'] },
        { id: 'l2', postedAt: '2026-12-03T00:00:00.000Z', status: 'EXPLAINED', services: ['AWS Lambda'] },
      ]);
      const res = await listRecent({ since: '2026-12-01', service: 'lambda', limit: 1 }, deps({ sendDdb: t.sendDdb, now }));
      expect(res).toMatchObject({ total: 2, count: 1 });
      expect(res.items.map((i) => i.id)).toEqual(['l2']);
      const next = await listRecent({ since: '2026-12-01', service: 'lambda', limit: 1, next_token: res.next_token }, deps({ sendDdb: t.sendDdb, now }));
      expect(next.items.map((i) => i.id)).toEqual(['l1']);
    });

    it('不正な next_token と until は、ツールのエラーとして返す', async () => {
      const t = table([]);
      const d = deps({ sendDdb: t.sendDdb, now });
      expect(await runTool('list_recent', { next_token: 'not-a-token' }, d)).toMatchObject({ error: expect.stringContaining('next_token') });
      expect(await runTool('list_recent', { until: 'someday' }, d)).toMatchObject({ error: expect.stringContaining('until') });
      expect(await runTool('list_recent', { since: '2026-12-05', until: '2026-12-01' }, d)).toMatchObject({ error: expect.stringContaining('since') });
    });
  });
});
