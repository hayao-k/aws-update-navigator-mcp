import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  QueryCommand,
  UpdateCommand,
  type BatchGetCommandOutput,
  type QueryCommandOutput,
} from '@aws-sdk/lib-dynamodb';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { Context } from 'aws-lambda';
import { buildParentMessage, buildThreadMessage, type PostableUpdate } from '../shared/slack-blocks';
import { postMessage, SlackApiError, type HttpPost } from '../shared/slack-client';
import { Status, STATUS_INDEX } from '../shared/update-status';

/** Secrets Manager に保存する Slack 設定 */
export interface SlackConfig {
  botToken: string;
  channelId: string;
}

export interface PostConfig {
  tableName: string;
  maxPostAttempts: number;
  leaseMinutes: number;
  /** 1 回の実行で投稿する最大件数 */
  maxPostsPerRun: number;
  /** 投稿の間隔（chat.postMessage は 1 チャンネルあたり約 1 件/秒） */
  intervalMs: number;
}

export interface PostDeps {
  send: DynamoDBDocumentClient['send'];
  getSlackConfig: () => Promise<SlackConfig | undefined>;
  httpPost?: HttpPost;
  sleep?: (ms: number) => Promise<void>;
  /** Lambda の残り時間（ミリ秒）。少なくなったら途中で打ち切る */
  remainingMs?: () => number;
  now?: () => Date;
}

export interface PostResult {
  skipped?: 'slack-not-configured';
  posted: string[];
  failed: string[];
  remaining: number;
}

const SAFETY_MARGIN_MS = 60_000;
const log = (msg: string, extra?: unknown) => console.log(JSON.stringify({ msg, ...(extra as object) }));

/** EXPLAINED の記事 ID を掲載日時の古い順に返す */
async function findExplained(send: PostDeps['send'], cfg: PostConfig): Promise<string[]> {
  const ids: string[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const res: QueryCommandOutput = await send(
      new QueryCommand({
        TableName: cfg.tableName,
        IndexName: STATUS_INDEX,
        KeyConditionExpression: '#s = :s',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':s': Status.Explained },
        ExclusiveStartKey: startKey,
        ScanIndexForward: true,
      }),
    );
    ids.push(...(res.Items ?? []).map((i) => i.id as string));
    startKey = res.LastEvaluatedKey;
  } while (startKey);
  return ids;
}

/**
 * 投稿用のリースを取る。並行実行による二重投稿を防ぐ。
 * 取れたら最新のアイテムを返す（親メッセージ投稿済みかどうかの判定に使う）。
 */
async function claimForPost(
  send: PostDeps['send'],
  cfg: PostConfig,
  id: string,
  now: Date,
): Promise<Record<string, any> | undefined> {
  try {
    const res = await send(
      new UpdateCommand({
        TableName: cfg.tableName,
        Key: { id },
        UpdateExpression: 'SET postLeaseUntil = :lease',
        ConditionExpression:
          '#s = :explained AND (attribute_not_exists(postLeaseUntil) OR postLeaseUntil < :now) AND ' +
          '(attribute_not_exists(postAttempts) OR postAttempts < :max)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':explained': Status.Explained,
          ':lease': new Date(now.getTime() + cfg.leaseMinutes * 60_000).toISOString(),
          ':now': now.toISOString(),
          ':max': cfg.maxPostAttempts,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return res.Attributes;
  } catch (err) {
    if ((err as Error).name === 'ConditionalCheckFailedException') return undefined;
    throw err;
  }
}

/** related_updates の記事のタイトルと URL を引く（見つからないものは飛ばす） */
async function loadRelated(send: PostDeps['send'], cfg: PostConfig, ids: string[] | undefined) {
  if (!ids?.length) return [];
  const res: BatchGetCommandOutput = await send(
    new BatchGetCommand({
      RequestItems: {
        [cfg.tableName]: {
          Keys: ids.map((id) => ({ id })),
          ProjectionExpression: 'id, #u, title, explanation.title_ja',
          ExpressionAttributeNames: { '#u': 'url' },
        },
      },
    }),
  );
  const byId = new Map((res.Responses?.[cfg.tableName] ?? []).map((r) => [r.id as string, r]));
  return ids
    .map((id) => byId.get(id))
    .filter((r): r is Record<string, any> => !!r)
    .map((r) => ({ url: r.url as string, title: (r.explanation?.title_ja as string | undefined) ?? (r.title as string) }));
}

async function update(send: PostDeps['send'], cfg: PostConfig, id: string, expr: string, values: Record<string, unknown>, condition?: string) {
  await send(
    new UpdateCommand({
      TableName: cfg.tableName,
      Key: { id },
      UpdateExpression: expr,
      ConditionExpression: condition,
      ExpressionAttributeNames: expr.includes('#s') || condition?.includes('#s') ? { '#s': 'status' } : undefined,
      ExpressionAttributeValues: values,
    }),
  );
}

export async function postPending(cfg: PostConfig, deps: PostDeps): Promise<PostResult> {
  const slack = await deps.getSlackConfig();
  if (!slack?.botToken || !slack.channelId) {
    log('Slack is not configured yet; skipping posting');
    return { skipped: 'slack-not-configured', posted: [], failed: [], remaining: 0 };
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => new Date());
  const remainingMs = deps.remainingMs ?? (() => Number.POSITIVE_INFINITY);
  const post = (message: Parameters<typeof postMessage>[0], threadTs?: string) =>
    postMessage(message, { token: slack.botToken, channel: slack.channelId, threadTs, httpPost: deps.httpPost, sleep });

  const ids = await findExplained(deps.send, cfg);
  const posted: string[] = [];
  const failed: string[] = [];

  for (const id of ids) {
    if (posted.length + failed.length >= cfg.maxPostsPerRun || remainingMs() < SAFETY_MARGIN_MS) break;
    const item = await claimForPost(deps.send, cfg, id, now());
    if (!item) continue;
    const update_: PostableUpdate = {
      id: item.id,
      url: item.url,
      title: item.title,
      postedAt: item.postedAt,
      discoveredAt: item.discoveredAt,
      explanation: item.explanation,
      modelId: item.modelId,
    };

    try {
      // 親メッセージ投稿済み（前回スレッドだけ失敗した）なら、スレッドだけ投稿する
      let parentTs: string | undefined = item.slackTs;
      if (!parentTs) {
        parentTs = await post(buildParentMessage(update_));
        await update(deps.send, cfg, id, 'SET slackTs = :ts, slackChannel = :ch', { ':ts': parentTs, ':ch': slack.channelId });
        await sleep(cfg.intervalMs);
      }
      update_.related = await loadRelated(deps.send, cfg, item.explanation?.related_updates);
      const threadTs = await post(buildThreadMessage(update_), parentTs);
      await update(
        deps.send,
        cfg,
        id,
        'SET #s = :posted, slackThreadTs = :tts, postedToSlackAt = :now, updatedAt = :now REMOVE postLeaseUntil, lastPostError',
        { ':posted': Status.Posted, ':tts': threadTs, ':now': now().toISOString(), ':explained': Status.Explained },
        '#s = :explained',
      );
      posted.push(id);
      log('posted to slack', { id, slackTs: parentTs });
    } catch (err) {
      const configError = err instanceof SlackApiError && err.configError;
      // 設定の誤りは記事の試行回数に数えない（設定を直せば全件投稿できるようにする）
      await update(
        deps.send,
        cfg,
        id,
        configError
          ? 'SET lastPostError = :err, updatedAt = :now REMOVE postLeaseUntil'
          : 'SET lastPostError = :err, updatedAt = :now ADD postAttempts :one REMOVE postLeaseUntil',
        configError
          ? { ':err': String(err).slice(0, 1000), ':now': now().toISOString() }
          : { ':err': String(err).slice(0, 1000), ':now': now().toISOString(), ':one': 1 },
      );
      if (configError) throw err;
      failed.push(id);
      log('failed to post to slack', { id, error: String(err) });
    }
    await sleep(cfg.intervalMs);
  }

  const result = { posted, failed, remaining: Math.max(0, ids.length - posted.length - failed.length) };
  log('post finished', { posted: posted.length, failed: failed.length, remaining: result.remaining });
  return result;
}

// ---- Lambda エントリポイント ----
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const secrets = new SecretsManagerClient({});

/**
 * 実行のたびに Secret を読む（キャッシュしない）。読み取りは 1 実行 1 回で費用は無視できる。
 * キャッシュすると、設定を変えても最大でキャッシュ期間ぶん反映されず紛らわしいため。
 */
async function loadSlackConfig(): Promise<SlackConfig | undefined> {
  const res = await secrets.send(new GetSecretValueCommand({ SecretId: process.env.SLACK_SECRET_ARN! }));
  try {
    const parsed = JSON.parse(res.SecretString ?? '{}') as Partial<SlackConfig>;
    return { botToken: parsed.botToken?.trim() ?? '', channelId: parsed.channelId?.trim() ?? '' };
  } catch {
    throw new Error('Slack secret must be JSON: {"botToken": "xoxb-...", "channelId": "C..."}');
  }
}

export const handler = async (_event: unknown, context: Context): Promise<PostResult> =>
  postPending(
    {
      tableName: process.env.TABLE_NAME!,
      maxPostAttempts: Number(process.env.MAX_POST_ATTEMPTS ?? 5),
      leaseMinutes: Number(process.env.POST_LEASE_MINUTES ?? 15),
      maxPostsPerRun: Number(process.env.MAX_POSTS_PER_RUN ?? 40),
      intervalMs: Number(process.env.POST_INTERVAL_MS ?? 1100),
    },
    {
      send: doc.send.bind(doc) as DynamoDBDocumentClient['send'],
      getSlackConfig: loadSlackConfig,
      remainingMs: () => context.getRemainingTimeInMillis(),
    },
  );
