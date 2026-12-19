import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  type BatchGetCommandOutput,
  type QueryCommandOutput,
} from '@aws-sdk/lib-dynamodb';
import { QueryVectorsCommand, S3VectorsClient, type QueryVectorsCommandInput } from '@aws-sdk/client-s3vectors';
import type { Context } from 'aws-lambda';
import { bedrockInvoker, embed, type InvokeModel } from '../shared/embedding';
import { buildFilter, parseDateBound, SEARCH_INDEX } from '../shared/search-index';
import { Status, STATUS_INDEX } from '../shared/update-status';
import { toItemId } from '../shared/whats-new-client';

/**
 * AgentCore Gateway の Lambda ターゲット。過去の解説を MCP ツールとして提供する。
 * Gateway はツールの引数を event に、ツール名を context.clientContext.custom.bedrockAgentCoreToolName に入れて呼ぶ。
 * ツール名は "<ターゲット名>___<ツール名>" の形式。
 */
export const TOOL_NAMES = ['search_updates', 'get_update', 'list_recent'] as const;
type ToolName = (typeof TOOL_NAMES)[number];

export interface ToolsDeps {
  tableName: string;
  vectorBucketName: string;
  indexName: string;
  sendDdb: DynamoDBDocumentClient['send'];
  sendVectors: S3VectorsClient['send'];
  invokeEmbedding: InvokeModel;
  now?: () => Date;
}

class ToolInputError extends Error {}

const clampInt = (v: unknown, def: number, min: number, max: number) => {
  const n = Math.trunc(Number(v ?? def));
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
};
const toIso = (epochSec: unknown) => (typeof epochSec === 'number' ? new Date(epochSec * 1000).toISOString() : undefined);

/** ツール名から "<ターゲット名>___" を外す */
export function resolveToolName(raw: string | undefined): ToolName | undefined {
  const name = (raw ?? '').split('___').pop() ?? '';
  return (TOOL_NAMES as readonly string[]).includes(name) ? (name as ToolName) : undefined;
}

// ---- search_updates: ハイブリッド検索（意味 + キーワード） ----
export async function searchUpdates(args: Record<string, unknown>, deps: ToolsDeps) {
  const query = String(args.query ?? '').trim();
  if (!query) throw new ToolInputError('query is required');
  const limit = clampInt(args.limit, 10, 1, 30);
  const services = Array.isArray(args.services) ? args.services.map(String).filter(Boolean) : undefined;
  const filter = buildFilter({
    services,
    since: args.since ? String(args.since) : undefined,
    until: args.until ? String(args.until) : undefined,
  });
  const [queryVector] = await embed([query], 'search_query', deps.invokeEmbedding);
  // queryTexts は 1 エントリ 1,024 文字まで
  const text = query.slice(0, 1024);
  const res = await deps.sendVectors(
    new QueryVectorsCommand({
      vectorBucketName: deps.vectorBucketName,
      indexName: deps.indexName,
      topK: limit,
      queryVector: { float32: queryVector },
      queryTexts: SEARCH_INDEX.textSearch.map((t) => ({ metadataKey: t.metadataKey, text })),
      filter: filter as QueryVectorsCommandInput['filter'],
      returnMetadata: true,
      returnScores: true,
    }),
  );
  const results = (res.vectors ?? []).map((v) => {
    const m = (v.metadata ?? {}) as Record<string, unknown>;
    return {
      id: v.key,
      url: m.url,
      title_ja: m.title_ja || undefined,
      title: m.title,
      postedAt: toIso(m.postedAt),
      services: m.services,
      summary: m.summary,
      explained: m.explained,
    };
  });
  return { query, count: results.length, results, hint: results.length ? 'Use get_update with an id to read the full explanation.' : 'No matches. Try different keywords, or remove filters.' };
}

// ---- get_update: 1 件の解説全文 ----
export async function getUpdate(args: Record<string, unknown>, deps: ToolsDeps) {
  const raw = String(args.id ?? args.url ?? '').trim();
  const id = raw.startsWith('http') || raw.startsWith('/') ? toItemId(raw) : raw.replace(/^\/+|\/+$/g, '');
  if (!id) throw new ToolInputError('id (e.g. "2026/11/foo") or a What\'s New URL is required');
  const res = await deps.sendDdb(new GetCommand({ TableName: deps.tableName, Key: { id } }));
  const item = res.Item;
  if (!item) return { found: false, id };
  const base = { found: true, id, url: item.url, title: item.title, postedAt: item.postedAt, status: item.status };
  if (item.explanation) {
    return { ...base, explanation: item.explanation, explainedAt: item.explainedAt, modelId: item.modelId };
  }
  return {
    ...base,
    note: 'This update has not been explained yet (it was registered before the service started, or explanation failed). The original English text is included instead.',
    bodyText: item.bodyText,
  };
}

// ---- list_recent: 最近の解説一覧（掲載日時の新しい順） ----
export async function listRecent(args: Record<string, unknown>, deps: ToolsDeps) {
  const days = clampInt(args.days, 7, 1, 90);
  const limit = clampInt(args.limit, 30, 1, 100);
  const service = args.service ? String(args.service).toLowerCase() : undefined;
  const now = (deps.now ?? (() => new Date()))();
  const sinceMs = args.since ? parseDateBound(String(args.since), 'start') : now.getTime() - days * 86_400_000;
  const since = new Date(Number.isFinite(sinceMs) ? sinceMs : now.getTime() - days * 86_400_000).toISOString();

  const ids: Array<{ id: string; postedAt: string }> = [];
  for (const status of [Status.Explained, Status.Posted]) {
    let startKey: Record<string, unknown> | undefined;
    do {
      const res: QueryCommandOutput = await deps.sendDdb(
        new QueryCommand({
          TableName: deps.tableName,
          IndexName: STATUS_INDEX,
          KeyConditionExpression: '#s = :s AND postedAt >= :since',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':s': status, ':since': since },
          ExclusiveStartKey: startKey,
        }),
      );
      ids.push(...(res.Items ?? []).map((i) => ({ id: i.id as string, postedAt: i.postedAt as string })));
      startKey = res.LastEvaluatedKey;
    } while (startKey);
  }
  ids.sort((a, b) => b.postedAt.localeCompare(a.postedAt));

  // サービスで絞る場合は、取得後に部分一致（大文字小文字を無視）で判定する
  const items: Array<Record<string, unknown>> = [];
  for (let i = 0; i < ids.length && items.length < limit; i += 100) {
    const keys = ids.slice(i, i + 100).map(({ id }) => ({ id }));
    const res: BatchGetCommandOutput = await deps.sendDdb(
      new BatchGetCommand({
        RequestItems: {
          [deps.tableName]: {
            Keys: keys,
            ProjectionExpression: 'id, #u, title, postedAt, explanation.title_ja, explanation.summary, services',
            ExpressionAttributeNames: { '#u': 'url' },
          },
        },
      }),
    );
    const byId = new Map((res.Responses?.[deps.tableName] ?? []).map((r) => [r.id as string, r]));
    for (const { id } of ids.slice(i, i + 100)) {
      const r = byId.get(id);
      if (!r) continue;
      const svcs = (r.services as string[] | undefined) ?? [];
      if (service && !svcs.some((s) => s.toLowerCase().includes(service))) continue;
      items.push({
        id,
        url: r.url,
        title_ja: (r.explanation as { title_ja?: string } | undefined)?.title_ja,
        title: r.title,
        postedAt: r.postedAt,
        services: svcs,
        summary: (r.explanation as { summary?: string } | undefined)?.summary,
      });
      if (items.length >= limit) break;
    }
  }
  return { since, count: items.length, items };
}

export async function runTool(name: ToolName, args: Record<string, unknown>, deps: ToolsDeps) {
  try {
    switch (name) {
      case 'search_updates':
        return await searchUpdates(args, deps);
      case 'get_update':
        return await getUpdate(args, deps);
      case 'list_recent':
        return await listRecent(args, deps);
    }
  } catch (err) {
    if (err instanceof ToolInputError) return { error: err.message };
    throw err;
  }
}

// ---- Lambda エントリポイント ----
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const vectors = new S3VectorsClient({});
const invokeEmbedding = bedrockInvoker();

export const handler = async (event: Record<string, unknown>, context: Context) => {
  const raw = (context.clientContext?.custom as Record<string, string> | undefined)?.bedrockAgentCoreToolName;
  const name = resolveToolName(raw);
  console.log(JSON.stringify({ msg: 'tool call', tool: raw, args: event }));
  if (!name) return { error: `Unknown tool: ${raw}` };
  return runTool(name, event ?? {}, {
    tableName: process.env.TABLE_NAME!,
    vectorBucketName: process.env.VECTOR_BUCKET_NAME!,
    indexName: process.env.VECTOR_INDEX_NAME!,
    sendDdb: ddb.send.bind(ddb) as DynamoDBDocumentClient['send'],
    sendVectors: vectors.send.bind(vectors) as S3VectorsClient['send'],
    invokeEmbedding,
  });
};
