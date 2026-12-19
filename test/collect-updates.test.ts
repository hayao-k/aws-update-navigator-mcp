import { describe, expect, it } from 'vitest';
import { collect, resolveLookbackHours, type CollectConfig } from '../functions/collect-updates/index';
import type { FetchLike } from '../functions/shared/whats-new-client';

/**
 * collect-updates が使う 4 種類のコマンドだけを解釈する、インメモリの簡易 DynamoDB。
 * 条件式は collect-updates が実際に使う形だけを評価する。
 */
class FakeTable {
  items = new Map<string, Record<string, any>>();
  calls: Record<string, number> = {};

  send = async (cmd: { constructor: { name: string }; input: any }): Promise<any> => {
    const input = cmd.input;
    this.calls[cmd.constructor.name] = (this.calls[cmd.constructor.name] ?? 0) + 1;
    switch (cmd.constructor.name) {
      case 'BatchGetCommand': {
        const [table, req] = Object.entries(input.RequestItems)[0] as [string, { Keys: Array<{ id: string }> }];
        if (req.Keys.length > 100) throw new Error('BatchGet over 100 keys');
        return { Responses: { [table]: req.Keys.filter((k) => this.items.has(k.id)).map((k) => ({ id: k.id })) } };
      }
      case 'PutCommand': {
        if (this.items.has(input.Item.id)) throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
        this.items.set(input.Item.id, { ...input.Item });
        return {};
      }
      case 'QueryCommand': {
        const v = input.ExpressionAttributeValues;
        const rows = [...this.items.values()]
          .filter((i) => i.status === v[':s'])
          .filter((i) => (input.FilterExpression?.includes('attempts < :max') ? i.attempts < v[':max'] : true))
          .filter((i) => (input.FilterExpression?.includes('leaseUntil < :now') ? i.leaseUntil < v[':now'] : true))
          .sort((a, b) => a.postedAt.localeCompare(b.postedAt));
        return { Items: rows.map((r) => ({ id: r.id })) };
      }
      case 'UpdateCommand': {
        const v = input.ExpressionAttributeValues;
        const item = this.items.get(input.Key.id)!;
        const ok =
          item.status === 'PENDING' ||
          (item.status === 'FAILED' && item.attempts < v[':max']) ||
          (item.status === 'PROCESSING' && item.leaseUntil < v[':now'] && item.attempts < v[':max']);
        if (!ok) throw Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });
        Object.assign(item, { status: 'PROCESSING', leaseUntil: v[':lease'], updatedAt: v[':now'], attempts: item.attempts + 1 });
        return {};
      }
      default:
        throw new Error(`unexpected command ${cmd.constructor.name}`);
    }
  };
}

const cfg: CollectConfig = { tableName: 't', lookbackHours: 72, maxItemsPerRun: 2, maxAttempts: 3, leaseMinutes: 60 };

const apiWith = (entries: Array<[slug: string, postedAt: string]>): FetchLike => async () => ({
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({
      items: entries.map(([slug, d]) => ({
        item: { additionalFields: { headline: slug, headlineUrl: `/about-aws/whats-new/2026/11/${slug}/`, postBody: '<p>b</p>', postDateTime: d } },
      })),
    }),
});

const now = new Date('2026-11-22T12:00:00Z');

describe('collect', () => {
  it('新着を登録し、古い順に上限件数まで claim する', async () => {
    const t = new FakeTable();
    const res = await collect(
      cfg,
      t.send as any,
      apiWith([['c', '2026-11-22T10:00:00Z'], ['b', '2026-11-22T09:00:00Z'], ['a', '2026-11-22T08:00:00Z']]),
      now,
    );
    expect(res).toMatchObject({ source: 'api', lookbackHours: 72, fetched: 3, inserted: 3, ids: ['2026/11/a', '2026/11/b'] });
    expect(t.items.get('2026/11/a')).toMatchObject({ status: 'PROCESSING', attempts: 1 });
    expect(t.items.get('2026/11/c')).toMatchObject({ status: 'PENDING', attempts: 0 });
  });

  it('既に登録済みの記事は再登録しない（掲載日時が古くても ID で判定）', async () => {
    const t = new FakeTable();
    const fetchImpl = apiWith([['a', '2026-11-22T08:00:00Z']]);
    await collect(cfg, t.send as any, fetchImpl, now);
    t.items.get('2026/11/a')!.status = 'EXPLAINED';
    t.calls = {};
    const second = await collect(cfg, t.send as any, fetchImpl, new Date(now.getTime() + 1_800_000));
    expect(second).toMatchObject({ inserted: 0, ids: [] });
    // 登録済みは BatchGet の事前チェックで弾くので、書き込みは発生しない
    expect(t.calls.PutCommand).toBeUndefined();
  });

  it('取得件数が 100 を超えても BatchGet を分割して登録済みを判定する', async () => {
    const t = new FakeTable();
    const entries = Array.from({ length: 250 }, (_, i) => [`x${i}`, '2026-11-22T08:00:00Z'] as [string, string]);
    await collect({ ...cfg, seed: true }, t.send as any, apiWith(entries), now);
    t.calls = {};
    const res = await collect(cfg, t.send as any, apiWith(entries), now);
    expect(res.inserted).toBe(0);
    expect(t.calls.BatchGetCommand).toBe(3);
  });

  it('seed モードでは SEEDED として登録するだけで、解説対象にしない', async () => {
    const t = new FakeTable();
    const sweep = { ...cfg, lookbackHours: 720 };
    const res = await collect({ ...sweep, seed: true }, t.send as any, apiWith([['old', '2026-11-01T00:00:00Z']]), now);
    expect(res).toMatchObject({ inserted: 1, ids: [] });
    expect(t.items.get('2026/11/old')).toMatchObject({ status: 'SEEDED' });
    // 次の通常実行でも SEEDED は処理しない
    const next = await collect(sweep, t.send as any, apiWith([['old', '2026-11-01T00:00:00Z']]), now);
    expect(next).toMatchObject({ inserted: 0, ids: [] });
  });

  it('遅れて掲載された過去日付の記事も、未登録なら拾う', async () => {
    const t = new FakeTable();
    await collect(cfg, t.send as any, apiWith([['new', '2026-11-22T10:00:00Z']]), now);
    t.items.get('2026/11/new')!.status = 'EXPLAINED';
    // 次の実行で、14 時間前の掲載日時を持つ記事が初めて現れる
    const res = await collect(
      cfg,
      t.send as any,
      apiWith([['new', '2026-11-22T10:00:00Z'], ['late', '2026-11-21T22:00:00Z']]),
      new Date(now.getTime() + 1_800_000),
    );
    expect(res).toMatchObject({ inserted: 1, ids: ['2026/11/late'] });
  });

  it('FAILED は上限回数まで、PROCESSING はリース切れのときだけ再 claim する', async () => {
    const t = new FakeTable();
    const base = { url: 'u', title: 't', bodyText: '', tags: [] };
    t.items.set('2026/11/f1', { ...base, id: '2026/11/f1', postedAt: '2026-11-22T01:00:00Z', status: 'FAILED', attempts: 1 });
    t.items.set('2026/11/f3', { ...base, id: '2026/11/f3', postedAt: '2026-11-22T02:00:00Z', status: 'FAILED', attempts: 3 });
    t.items.set('2026/11/p-live', {
      ...base, id: '2026/11/p-live', postedAt: '2026-11-22T03:00:00Z', status: 'PROCESSING', attempts: 1, leaseUntil: '2026-11-22T12:30:00.000Z',
    });
    t.items.set('2026/11/p-stale', {
      ...base, id: '2026/11/p-stale', postedAt: '2026-11-22T04:00:00Z', status: 'PROCESSING', attempts: 1, leaseUntil: '2026-11-22T11:00:00.000Z',
    });
    const res = await collect({ ...cfg, maxItemsPerRun: 10 }, t.send as any, apiWith([]), now);
    expect(res.ids).toEqual(['2026/11/f1', '2026/11/p-stale']);
    expect(t.items.get('2026/11/f1')).toMatchObject({ status: 'PROCESSING', attempts: 2 });
  });
});

describe('resolveLookbackHours', () => {
  it('イベントの値を優先し、不正値は既定値、範囲外は上限に丸める', () => {
    expect(resolveLookbackHours({ lookbackHours: 720 }, 48)).toBe(720);
    expect(resolveLookbackHours({}, 48)).toBe(48);
    expect(resolveLookbackHours(undefined, 48)).toBe(48);
    expect(resolveLookbackHours({ lookbackHours: -1 }, 48)).toBe(48);
    expect(resolveLookbackHours({ lookbackHours: 'abc' as any }, 48)).toBe(48);
    expect(resolveLookbackHours({ lookbackHours: 99_999 }, 48)).toBe(24 * 90);
  });
});
