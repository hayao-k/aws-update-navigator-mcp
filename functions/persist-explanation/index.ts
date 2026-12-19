import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { S3VectorsClient } from '@aws-sdk/client-s3vectors';
import { bedrockInvoker } from '../shared/embedding';
import { indexUpdates, type IndexerDeps } from '../shared/indexer';
import { harnessText, parseExplanation, type Explanation, type HarnessTaskResult } from '../shared/schema';
import { Status } from '../shared/update-status';

/** Slack に表示する「アップデートからわかること」の最大数 */
export const MAX_FACTS = 5;

export interface PersistInput {
  id: string;
  url: string;
  title: string;
  postedAt: string;
  /** 全文検索（英語）用の本文 */
  bodyText?: string;
  harness: HarnessTaskResult;
}

export interface PersistDeps {
  tableName: string;
  bucketName: string;
  modelId: string;
  harnessArn: string;
  sendDdb: DynamoDBDocumentClient['send'];
  sendS3: S3Client['send'];
  /** 検索インデックス（S3 Vectors）への書き込み */
  indexer: IndexerDeps;
  now?: Date;
}

/**
 * harness の出力を検証し、S3（全文 JSON）→ 検索インデックス → DynamoDB（status=EXPLAINED）の順に保存する。
 * - 検証に失敗したら InvalidExplanation を投げ、Step Functions 側で FAILED に落とす。
 * - インデックスへの書き込みに失敗したら IndexingError を投げ、Step Functions 側で再試行する。
 *   EXPLAINED にするのを最後にしているので、「解説済みなのに検索できない」状態にはならない。
 */
export async function persist(input: PersistInput, deps: PersistDeps): Promise<{ id: string; status: string }> {
  const parsed: Explanation = parseExplanation(harnessText(input.harness));
  // facts はプロンプトで「重要な順に最大 5 個」と指示しているが、超えた場合は 6 個目以降を落とす
  // （スキーマで弾くと FAILED になり、解説をやり直すことになるため）。
  // related_updates は自分自身・重複を除き、最大 3 件にする
  const explanation: Explanation = {
    ...parsed,
    facts: parsed.facts.slice(0, MAX_FACTS),
    related_updates: [...new Set(parsed.related_updates.map((r) => r.trim()).filter((r) => r && r !== input.id))].slice(0, 3),
  };
  const now = (deps.now ?? new Date()).toISOString();
  const usage = input.harness.Usage ?? {};
  const s3Key = `explanations/${input.id}.json`;

  await deps.sendS3(
    new PutObjectCommand({
      Bucket: deps.bucketName,
      Key: s3Key,
      ContentType: 'application/json; charset=utf-8',
      Body: JSON.stringify(
        {
          id: input.id,
          url: input.url,
          title: input.title,
          postedAt: input.postedAt,
          explanation,
          meta: { modelId: deps.modelId, harnessArn: deps.harnessArn, explainedAt: now, usage, stopReason: input.harness.StopReason },
        },
        null,
        2,
      ),
    }),
  );

  await indexUpdates(
    [{ id: input.id, url: input.url, title: input.title, postedAt: input.postedAt, bodyText: input.bodyText, explanation }],
    deps.indexer,
  );

  await deps.sendDdb(
    new UpdateCommand({
      TableName: deps.tableName,
      Key: { id: input.id },
      UpdateExpression:
        'SET #s = :explained, explanation = :e, services = :svc, s3Key = :k, modelId = :m, ' +
        'inputTokens = :in, outputTokens = :out, totalTokens = :total, explainedAt = :now, updatedAt = :now ' +
        'REMOVE leaseUntil, lastError',
      // 遅れて完了した古い実行が、後の実行の結果を上書きしないようにする
      ConditionExpression: '#s = :processing',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':explained': Status.Explained,
        ':processing': Status.Processing,
        ':e': explanation,
        ':svc': explanation.services,
        ':k': s3Key,
        ':m': deps.modelId,
        ':in': usage.InputTokens ?? 0,
        ':out': usage.OutputTokens ?? 0,
        // harness の InputTokens はキャッシュ分を含まないため、コスト把握には totalTokens を使う
        ':total': usage.TotalTokens ?? 0,
        ':now': now,
      },
    }),
  );

  console.log(JSON.stringify({ msg: 'persisted', id: input.id, tokens: usage.TotalTokens, latencyMs: input.harness.Metrics?.LatencyMs }));
  return { id: input.id, status: Status.Explained };
}

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const s3 = new S3Client({});
const vectors = new S3VectorsClient({});
const invokeEmbedding = bedrockInvoker();

export const handler = async (event: PersistInput) =>
  persist(event, {
    tableName: process.env.TABLE_NAME!,
    bucketName: process.env.BUCKET_NAME!,
    modelId: process.env.MODEL_ID!,
    harnessArn: process.env.HARNESS_ARN!,
    sendDdb: ddb.send.bind(ddb) as DynamoDBDocumentClient['send'],
    sendS3: s3.send.bind(s3) as S3Client['send'],
    indexer: {
      vectorBucketName: process.env.VECTOR_BUCKET_NAME!,
      indexName: process.env.VECTOR_INDEX_NAME!,
      sendVectors: vectors.send.bind(vectors) as S3VectorsClient['send'],
      invokeEmbedding,
    },
  });
