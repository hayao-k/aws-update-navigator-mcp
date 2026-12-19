/**
 * DynamoDB の記事を S3 Vectors の検索インデックスに（再）登録する。
 * 解説済みの記事は日本語の解説で、未解説（SEEDED など）の記事は英語の原文で登録する。
 * 同じキーは上書きされるので、何度実行してもよい。
 *
 * 使い方（cdk-outputs.json からテーブル名とベクトルバケット名を読む）:
 *   AWS_PROFILE=<profile> AWS_REGION=ap-northeast-1 npx tsx scripts/reindex.ts [--dry-run]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, type ScanCommandOutput } from '@aws-sdk/lib-dynamodb';
import { S3VectorsClient } from '@aws-sdk/client-s3vectors';
import { bedrockInvoker } from '../functions/shared/embedding';
import { indexUpdates } from '../functions/shared/indexer';
import type { IndexableUpdate } from '../functions/shared/search-index';
import { VECTOR_INDEX_NAME } from '../infra/lib/archive-search';

const BATCH = 96;

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const outputs = JSON.parse(readFileSync(join(__dirname, '..', 'cdk-outputs.json'), 'utf-8')).AwsUpdateNavigator2;
  const tableName: string = outputs.UpdatesTableName;
  const vectorBucketName: string = outputs.VectorBucketName;
  if (!tableName || !vectorBucketName) throw new Error('UpdatesTableName / VectorBucketName not found in cdk-outputs.json');

  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const items: IndexableUpdate[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const res: ScanCommandOutput = await ddb.send(
      new ScanCommand({
        TableName: tableName,
        ProjectionExpression: 'id, #u, title, postedAt, bodyText, explanation',
        ExpressionAttributeNames: { '#u': 'url' },
        ExclusiveStartKey: startKey,
      }),
    );
    for (const r of res.Items ?? []) {
      items.push({ id: r.id, url: r.url, title: r.title, postedAt: r.postedAt, bodyText: r.bodyText, explanation: r.explanation });
    }
    startKey = res.LastEvaluatedKey;
  } while (startKey);

  const explained = items.filter((i) => i.explanation).length;
  console.log(`items: ${items.length} (explained: ${explained}, not explained: ${items.length - explained})`);
  if (dryRun) return;

  const vectors = new S3VectorsClient({});
  const deps = {
    vectorBucketName,
    indexName: VECTOR_INDEX_NAME,
    sendVectors: vectors.send.bind(vectors) as S3VectorsClient['send'],
    invokeEmbedding: bedrockInvoker(),
  };
  let done = 0;
  for (let i = 0; i < items.length; i += BATCH) {
    done += await indexUpdates(items.slice(i, i + BATCH), deps);
    console.log(`indexed ${done}/${items.length}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
