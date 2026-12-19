import { describe, expect, it } from 'vitest';
import { buildParentMessage, buildThreadMessage, escapeMrkdwn, formatJst, type PostableUpdate } from '../functions/shared/slack-blocks';
import { postMessage, SlackApiError, type HttpPost } from '../functions/shared/slack-client';
import { postPending, type PostConfig } from '../functions/post-to-slack/index';

const explanation = {
  title_ja: 'Amazon CloudWatch Omni が Azure に対応 <新機能> & more',
  services: ['Amazon CloudWatch'],
  summary: '概要です。',
  facts: ['事実1です。', '事実2です。'],
  use_cases: [
    { use_case: 'ユースケース1', who: 'SRE' },
    { use_case: 'ユースケース2', who: '運用担当' },
  ],
  caveats: '',
  related_updates: [],
  confidence: 'medium' as const,
};

const update = (over: Partial<PostableUpdate> = {}): PostableUpdate => ({
  id: '2026/11/foo',
  url: 'https://aws.amazon.com/about-aws/whats-new/2026/11/foo/',
  title: 'Amazon CloudWatch Omni now supports Azure',
  postedAt: '2026-11-21T01:10:00.000Z',
  discoveredAt: '2026-11-21T02:00:00.000Z',
  explanation,
  modelId: 'global.anthropic.claude-sonnet-5-5',
  ...over,
});

describe('slack-blocks', () => {
  it('mrkdwn の制御文字をエスケープする', () => {
    expect(escapeMrkdwn('a <b> & c')).toBe('a &lt;b&gt; &amp; c');
  });

  it('JST で日時を表示する', () => {
    expect(formatJst('2026-11-21T01:10:00.000Z')).toBe('2026/11/21 10:10 JST');
  });

  it('親メッセージはリンク付きタイトル・原題・掲載日時・サービスを含む', () => {
    const m = buildParentMessage(update());
    const json = JSON.stringify(m.blocks);
    expect(json).toContain('<https://aws.amazon.com/about-aws/whats-new/2026/11/foo/|Amazon CloudWatch Omni が Azure に対応 &lt;新機能&gt; &amp; more>');
    expect(json).toContain('Amazon CloudWatch Omni now supports Azure');
    expect(json).toContain('2026/11/21 10:10 JST');
    expect(m.text).toContain('https://aws.amazon.com/about-aws/whats-new/2026/11/foo/');
  });

  it('遅れて見つかった記事でも、遅延の注記は付けない', () => {
    const m = buildParentMessage(update({ discoveredAt: '2026-11-28T01:10:00.000Z' }));
    expect(JSON.stringify(m.blocks)).not.toContain('遅れて');
  });

  it('スレッドは「わかること（事実）」と「何ができるようになったか（推測）」を分け、根拠は載せない', () => {
    const m = buildThreadMessage(update());
    const json = JSON.stringify(m.blocks);
    expect(json).toContain('概要');
    expect(json).toContain('アップデートからわかること');
    expect(json).toContain('• 事実1です。');
    expect(json).toContain('何ができるようになったか*');
    expect(json).not.toContain('（仮説）');
    expect(json).toContain('1. ユースケース1（対象: SRE）');
    expect(json).toContain('2. ユースケース2（対象: 運用担当）');
    expect(json).not.toContain('根拠');
    expect(json).not.toContain('注意点');
    expect(json).toContain('解説の確度: 中');
  });

  it('旧形式の解説も新しい形で表示する', () => {
    const legacy = {
      title_ja: 't',
      services: ['AWS Quick'],
      summary: 's',
      what_changed: '変わりました。',
      hypotheses: [{ use_case: 'u1', who: 'w1', rationale: 'r1' }],
      caveats: '',
      related_updates: [],
      confidence: 'medium' as const,
    };
    const json = JSON.stringify(buildThreadMessage(update({ explanation: legacy })).blocks);
    expect(json).toContain('• 変わりました。');
    expect(json).toContain('1. u1（対象: w1）');
    expect(json).not.toContain('r1');
  });

  it('関連する過去のアップデートがあればリンクを並べる', () => {
    const m = buildThreadMessage(update({ related: [{ url: 'https://example.com/a/', title: '前のアップデート' }] }));
    const json = JSON.stringify(m.blocks);
    expect(json).toContain('関連する過去のアップデート');
    expect(json).toContain('<https://example.com/a/|前のアップデート>');
    expect(JSON.stringify(buildThreadMessage(update()).blocks)).not.toContain('関連する過去');
  });

  it('section の text は 3000 文字に切り詰める', () => {
    const m = buildThreadMessage(update({ explanation: { ...explanation, summary: 'あ'.repeat(5000) } }));
    const first = m.blocks[0] as { text: { text: string } };
    expect(first.text.text.length).toBeLessThanOrEqual(3000);
  });
});

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  status,
  text: async () => JSON.stringify(body),
  headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
});

describe('slack-client', () => {
  const noSleep = async () => {};

  it('成功したら ts を返し、unfurl を無効にして送る', async () => {
    let sent: any;
    const httpPost: HttpPost = async (_url, init) => ((sent = JSON.parse(init.body)), reply(200, { ok: true, ts: '1.0' }));
    await expect(postMessage({ text: 't', blocks: [] }, { token: 'x', channel: 'C1', threadTs: '0.5', httpPost, sleep: noSleep })).resolves.toBe('1.0');
    expect(sent).toMatchObject({ channel: 'C1', thread_ts: '0.5', unfurl_links: false, unfurl_media: false });
  });

  it('429 は Retry-After 秒待って再試行する', async () => {
    const waits: number[] = [];
    let n = 0;
    const httpPost: HttpPost = async () => (n++ === 0 ? reply(429, {}, { 'retry-after': '3' }) : reply(200, { ok: true, ts: '2.0' }));
    await expect(postMessage({ text: 't', blocks: [] }, { token: 'x', channel: 'C1', httpPost, sleep: async (ms) => void waits.push(ms) })).resolves.toBe('2.0');
    expect(waits).toEqual([3000]);
  });

  it('設定の誤り（not_in_channel など）は configError として区別する', async () => {
    const httpPost: HttpPost = async () => reply(200, { ok: false, error: 'not_in_channel' });
    const err = await postMessage({ text: 't', blocks: [] }, { token: 'x', channel: 'C1', httpPost, sleep: noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(SlackApiError);
    expect(err.configError).toBe(true);
    const httpPost2: HttpPost = async () => reply(200, { ok: false, error: 'invalid_blocks' });
    const err2 = await postMessage({ text: 't', blocks: [] }, { token: 'x', channel: 'C1', httpPost: httpPost2, sleep: noSleep }).catch((e) => e);
    expect(err2.configError).toBe(false);
  });
});

/** post-to-slack が使うコマンドだけを解釈する簡易 DynamoDB */
class FakeTable {
  items = new Map<string, Record<string, any>>();

  send = async (cmd: { constructor: { name: string }; input: any }): Promise<any> => {
    const input = cmd.input;
    const v = input.ExpressionAttributeValues ?? {};
    if (cmd.constructor.name === 'QueryCommand') {
      const rows = [...this.items.values()].filter((i) => i.status === v[':s']).sort((a, b) => a.postedAt.localeCompare(b.postedAt));
      return { Items: rows.map((r) => ({ id: r.id })) };
    }
    if (cmd.constructor.name === 'BatchGetCommand') {
      const [table, req] = Object.entries(input.RequestItems)[0] as [string, { Keys: Array<{ id: string }> }];
      return { Responses: { [table]: req.Keys.map((k) => this.items.get(k.id)).filter(Boolean) } };
    }
    if (cmd.constructor.name !== 'UpdateCommand') throw new Error(`unexpected ${cmd.constructor.name}`);
    const item = this.items.get(input.Key.id)!;
    const expr: string = input.UpdateExpression;
    const fail = () => {
      throw Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });
    };
    if (expr === 'SET postLeaseUntil = :lease') {
      const ok =
        item.status === 'EXPLAINED' &&
        (!item.postLeaseUntil || item.postLeaseUntil < v[':now']) &&
        (item.postAttempts ?? 0) < v[':max'];
      if (!ok) fail();
      item.postLeaseUntil = v[':lease'];
      return { Attributes: { ...item } };
    }
    if (input.ConditionExpression === '#s = :explained' && item.status !== 'EXPLAINED') fail();
    if (expr.startsWith('SET slackTs')) Object.assign(item, { slackTs: v[':ts'], slackChannel: v[':ch'] });
    if (expr.startsWith('SET #s = :posted')) {
      Object.assign(item, { status: 'POSTED', slackThreadTs: v[':tts'] });
      delete item.postLeaseUntil;
    }
    if (expr.startsWith('SET lastPostError')) {
      item.lastPostError = v[':err'];
      if (expr.includes('ADD postAttempts')) item.postAttempts = (item.postAttempts ?? 0) + 1;
      delete item.postLeaseUntil;
    }
    return {};
  };

  add(id: string, postedAt: string, extra: Record<string, any> = {}) {
    this.items.set(id, { ...update({ id, postedAt }), status: 'EXPLAINED', ...extra });
  }
}

const cfg: PostConfig = { tableName: 't', maxPostAttempts: 5, leaseMinutes: 15, maxPostsPerRun: 40, intervalMs: 0 };
const slackConfig = async () => ({ botToken: 'xoxb-test', channelId: 'C123' });

/** Slack API のモック。親メッセージ（thread_ts なし）とスレッド返信を記録する */
function slackMock(fail?: (body: any) => string | undefined) {
  const calls: any[] = [];
  let ts = 0;
  const httpPost: HttpPost = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const error = fail?.(body);
    return reply(200, error ? { ok: false, error } : { ok: true, ts: `${++ts}.0` });
  };
  return { calls, httpPost };
}

describe('postPending', () => {
  it('Slack が未設定なら何もしない', async () => {
    const t = new FakeTable();
    t.add('a', '2026-11-21T00:00:00Z');
    const res = await postPending(cfg, { send: t.send as any, getSlackConfig: async () => ({ botToken: '', channelId: '' }) });
    expect(res.skipped).toBe('slack-not-configured');
    expect(t.items.get('a')!.status).toBe('EXPLAINED');
  });

  it('EXPLAINED を掲載日時の古い順に、親メッセージ + スレッドで投稿して POSTED にする', async () => {
    const t = new FakeTable();
    t.add('new', '2026-11-21T05:00:00Z');
    t.add('old', '2026-11-21T01:00:00Z');
    const slack = slackMock();
    const res = await postPending(cfg, { send: t.send as any, getSlackConfig: slackConfig, httpPost: slack.httpPost, sleep: async () => {} });
    expect(res.posted).toEqual(['old', 'new']);
    expect(slack.calls.map((c) => c.thread_ts ?? 'parent')).toEqual(['parent', '1.0', 'parent', '3.0']);
    expect(t.items.get('old')).toMatchObject({ status: 'POSTED', slackTs: '1.0', slackThreadTs: '2.0', slackChannel: 'C123' });
  });

  it('スレッドだけ失敗した記事は、次回スレッドだけを投稿する（親を二重投稿しない）', async () => {
    const t = new FakeTable();
    t.add('a', '2026-11-21T01:00:00Z');
    const first = slackMock((b) => (b.thread_ts ? 'invalid_blocks' : undefined));
    const r1 = await postPending(cfg, { send: t.send as any, getSlackConfig: slackConfig, httpPost: first.httpPost, sleep: async () => {} });
    expect(r1.failed).toEqual(['a']);
    expect(t.items.get('a')).toMatchObject({ status: 'EXPLAINED', slackTs: '1.0', postAttempts: 1 });

    const second = slackMock();
    const r2 = await postPending(cfg, { send: t.send as any, getSlackConfig: slackConfig, httpPost: second.httpPost, sleep: async () => {} });
    expect(r2.posted).toEqual(['a']);
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0].thread_ts).toBe('1.0');
  });

  it('設定の誤りは試行回数を増やさず、実行を失敗させる', async () => {
    const t = new FakeTable();
    t.add('a', '2026-11-21T01:00:00Z');
    t.add('b', '2026-11-21T02:00:00Z');
    const slack = slackMock(() => 'not_in_channel');
    await expect(
      postPending(cfg, { send: t.send as any, getSlackConfig: slackConfig, httpPost: slack.httpPost, sleep: async () => {} }),
    ).rejects.toThrow(/not_in_channel/);
    expect(slack.calls).toHaveLength(1);
    expect(t.items.get('a')!.postAttempts).toBeUndefined();
    expect(t.items.get('a')!.postLeaseUntil).toBeUndefined();
  });

  it('試行回数が上限に達した記事と、他の実行がリース中の記事は飛ばす', async () => {
    const t = new FakeTable();
    t.add('maxed', '2026-11-21T01:00:00Z', { postAttempts: 5 });
    t.add('leased', '2026-11-21T02:00:00Z', { postLeaseUntil: '2999-01-01T00:00:00.000Z' });
    t.add('ok', '2026-11-21T03:00:00Z');
    const slack = slackMock();
    const res = await postPending(cfg, { send: t.send as any, getSlackConfig: slackConfig, httpPost: slack.httpPost, sleep: async () => {} });
    expect(res.posted).toEqual(['ok']);
  });

  it('related_updates の記事を引いてスレッドにリンクを付ける（見つからない ID は飛ばす）', async () => {
    const t = new FakeTable();
    t.add('prev', '2026-10-01T00:00:00Z', { status: 'POSTED' });
    t.add('a', '2026-11-21T01:00:00Z', { explanation: { ...explanation, related_updates: ['prev', 'missing'] } });
    const slack = slackMock();
    await postPending(cfg, { send: t.send as any, getSlackConfig: slackConfig, httpPost: slack.httpPost, sleep: async () => {} });
    const thread = JSON.stringify(slack.calls.find((c) => c.thread_ts)?.blocks);
    expect(thread).toContain('関連する過去のアップデート');
    expect(thread).toContain(t.items.get('prev')!.url);
    expect(thread.match(/• </g)).toHaveLength(1);
  });

  it('上限件数・残り時間で打ち切る', async () => {
    const t = new FakeTable();
    for (let i = 0; i < 5; i++) t.add(`i${i}`, `2026-11-21T0${i}:00:00Z`);
    const slack = slackMock();
    const res = await postPending({ ...cfg, maxPostsPerRun: 2 }, { send: t.send as any, getSlackConfig: slackConfig, httpPost: slack.httpPost, sleep: async () => {} });
    expect(res).toMatchObject({ posted: ['i0', 'i1'], remaining: 3 });
    const res2 = await postPending(cfg, { send: t.send as any, getSlackConfig: slackConfig, httpPost: slack.httpPost, sleep: async () => {}, remainingMs: () => 30_000 });
    expect(res2.posted).toEqual([]);
  });
});
