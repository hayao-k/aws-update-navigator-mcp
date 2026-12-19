import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  type BatchGetCommandOutput,
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { fetchUpdates, type FetchLike, type WhatsNewItem } from '../shared/whats-new-client';
import { Status, STATUS_INDEX } from '../shared/update-status';

const BODY_MAX_CHARS = 12_000;
const BATCH_GET_MAX_KEYS = 100;
/** 取得範囲の上限。fetchFromApi が遡れる範囲（約 3 か月）に合わせる。 */
export const MAX_LOOKBACK_HOURS = 24 * 90;

/** Step Functions の実行入力。スケジュールごとに取得範囲を変える（通常 7 日 / 拾い直し 30 日）。 */
export interface CollectEvent {
  lookbackHours?: number;
  /**
   * 初回登録モード。取得した記事を SEEDED として登録するだけで、解説対象にはしない。
   * 運用開始前の記事が「新着」として大量に解説・投稿されるのを防ぐため、デプロイ直後に 1 回だけ実行する。
   */
  seed?: boolean;
}

export interface CollectConfig {
  tableName: string;
  /** 掲載日時がこの時間内の記事を対象にする */
  lookbackHours: number;
  maxItemsPerRun: number;
  maxAttempts: number;
  leaseMinutes: number;
  seed?: boolean;
}

export interface CollectResult {
  source: 'api' | 'rss';
  lookbackHours: number;
  fetched: number;
  inserted: number;
  /** この実行で解説する記事 ID（claim 済み） */
  ids: string[];
}

type Send = DynamoDBDocumentClient['send'];

const log = (msg: string, extra?: unknown) => console.log(JSON.stringify({ msg, ...(extra as object) }));

/** 登録済みの ID を BatchGetItem でまとめて調べる。取得範囲を広げても書き込みが増えないようにするため。 */
async function findExisting(send: Send, cfg: CollectConfig, ids: string[]): Promise<Set<string>> {
  const existing = new Set<string>();
  for (let i = 0; i < ids.length; i += BATCH_GET_MAX_KEYS) {
    let keys: Array<Record<string, unknown>> | undefined = ids.slice(i, i + BATCH_GET_MAX_KEYS).map((id) => ({ id }));
    for (let attempt = 0; keys && keys.length > 0; attempt++) {
      if (attempt >= 5) throw new Error(`BatchGetItem left ${keys.length} unprocessed keys`);
      if (attempt > 0) await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
      const res: BatchGetCommandOutput = await send(
        new BatchGetCommand({
          RequestItems: { [cfg.tableName]: { Keys: keys, ProjectionExpression: 'id' } },
        }),
      );
      for (const row of res.Responses?.[cfg.tableName] ?? []) existing.add(row.id as string);
      keys = res.UnprocessedKeys?.[cfg.tableName]?.Keys;
    }
  }
  return existing;
}

/**
 * 新着を PENDING として登録する。
 * 事前チェックで弾けなかった競合（並行実行）も、条件付き書き込みで弾く（冪等）。
 */
async function insertNew(send: Send, cfg: CollectConfig, items: WhatsNewItem[], now: Date): Promise<number> {
  const existing = await findExisting(send, cfg, items.map((i) => i.id));
  let inserted = 0;
  for (const item of items.filter((i) => !existing.has(i.id))) {
    try {
      await send(
        new PutCommand({
          TableName: cfg.tableName,
          Item: {
            id: item.id,
            url: item.url,
            title: item.title,
            postedAt: item.postedAt,
            bodyText: item.bodyText.slice(0, BODY_MAX_CHARS),
            tags: item.tags,
            status: cfg.seed ? Status.Seeded : Status.Pending,
            attempts: 0,
            discoveredAt: now.toISOString(),
            updatedAt: now.toISOString(),
          },
          ConditionExpression: 'attribute_not_exists(id)',
        }),
      );
      inserted++;
      if (!cfg.seed) {
        // 掲載日時と発見時刻のずれ。取得範囲（7 日 / 30 日）が妥当かを運用で確かめるために残す
        const lagHours = Math.round(((now.getTime() - Date.parse(item.postedAt)) / 3_600_000) * 10) / 10;
        log('new update', { id: item.id, postedAt: item.postedAt, lagHours });
      }
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException || (err as Error).name === 'ConditionalCheckFailedException') {
        continue;
      }
      throw err;
    }
  }
  return inserted;
}

/** status ごとに処理候補を古い順（postedAt 昇順）に集める。 */
async function findCandidates(send: Send, cfg: CollectConfig, now: string): Promise<string[]> {
  const queries: Array<{ status: string; filter?: string; values?: Record<string, unknown> }> = [
    { status: Status.Pending },
    { status: Status.Failed, filter: 'attempts < :max', values: { ':max': cfg.maxAttempts } },
    {
      status: Status.Processing,
      filter: 'leaseUntil < :now AND attempts < :max',
      values: { ':now': now, ':max': cfg.maxAttempts },
    },
  ];
  const ids: string[] = [];
  for (const q of queries) {
    let startKey: Record<string, unknown> | undefined;
    do {
      const res = await send(
        new QueryCommand({
          TableName: cfg.tableName,
          IndexName: STATUS_INDEX,
          KeyConditionExpression: '#s = :s',
          FilterExpression: q.filter,
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':s': q.status, ...q.values },
          ExclusiveStartKey: startKey,
          ScanIndexForward: true,
        }),
      );
      ids.push(...(res.Items ?? []).map((i) => i.id as string));
      startKey = res.LastEvaluatedKey;
    } while (startKey && ids.length < cfg.maxItemsPerRun);
    if (ids.length >= cfg.maxItemsPerRun) break;
  }
  return ids.slice(0, cfg.maxItemsPerRun);
}

/**
 * PROCESSING に遷移させてリースを取る。並行実行が同じ記事を取った場合は条件付き更新で片方だけが成功する。
 */
async function claim(send: Send, cfg: CollectConfig, ids: string[], now: Date): Promise<string[]> {
  const nowIso = now.toISOString();
  const leaseUntil = new Date(now.getTime() + cfg.leaseMinutes * 60_000).toISOString();
  const claimed: string[] = [];
  for (const id of ids) {
    try {
      await send(
        new UpdateCommand({
          TableName: cfg.tableName,
          Key: { id },
          UpdateExpression: 'SET #s = :processing, leaseUntil = :lease, updatedAt = :now ADD attempts :one',
          ConditionExpression:
            '(#s = :pending) OR (#s = :failed AND attempts < :max) OR (#s = :processing AND leaseUntil < :now AND attempts < :max)',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: {
            ':processing': Status.Processing,
            ':pending': Status.Pending,
            ':failed': Status.Failed,
            ':lease': leaseUntil,
            ':now': nowIso,
            ':one': 1,
            ':max': cfg.maxAttempts,
          },
        }),
      );
      claimed.push(id);
    } catch (err) {
      if ((err as Error).name === 'ConditionalCheckFailedException') continue;
      throw err;
    }
  }
  return claimed;
}

export async function collect(
  cfg: CollectConfig,
  send: Send,
  fetchImpl: FetchLike = fetch,
  now: Date = new Date(),
): Promise<CollectResult> {
  const since = new Date(now.getTime() - cfg.lookbackHours * 3_600_000);
  const { source, items } = await fetchUpdates(since, fetchImpl, log);
  if (source === 'rss' && cfg.lookbackHours > 72) {
    log('RSS fallback covers only the latest ~100 items; older late-arriving updates may be missed', {
      lookbackHours: cfg.lookbackHours,
    });
  }
  const inserted = await insertNew(send, cfg, items, now);
  // seed モードでは解説しない（PENDING / FAILED の残りも次の通常実行に任せる）
  const candidates = cfg.seed ? [] : await findCandidates(send, cfg, now.toISOString());
  const ids = await claim(send, cfg, candidates, now);
  const result = { source, lookbackHours: cfg.lookbackHours, fetched: items.length, inserted, ids };
  log('collect finished', { ...result, ids: undefined, claimed: ids.length, candidates: candidates.length });
  return result;
}

/** イベントの lookbackHours を優先し、不正値なら既定値、範囲外なら上限・下限に丸める。 */
export function resolveLookbackHours(event: CollectEvent | undefined, fallback: number): number {
  const v = Number(event?.lookbackHours);
  if (!Number.isFinite(v) || v <= 0) return fallback;
  return Math.min(Math.max(v, 1), MAX_LOOKBACK_HOURS);
}

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

export const handler = async (event?: CollectEvent): Promise<CollectResult> =>
  collect(
    {
      tableName: process.env.TABLE_NAME!,
      lookbackHours: resolveLookbackHours(event, Number(process.env.DEFAULT_LOOKBACK_HOURS ?? 168)),
      maxItemsPerRun: Number(process.env.MAX_ITEMS_PER_RUN ?? 20),
      maxAttempts: Number(process.env.MAX_ATTEMPTS ?? 3),
      leaseMinutes: Number(process.env.LEASE_MINUTES ?? 60),
      seed: event?.seed === true,
    },
    doc.send.bind(doc) as Send,
  );
