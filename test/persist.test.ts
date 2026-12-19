import { describe, expect, it } from 'vitest';
import { persist } from '../functions/persist-explanation/index';

const explanation = {
  title_ja: 'タイトル',
  services: ['AWS Lambda'],
  summary: '概要',
  facts: ['事実1', '事実2', '事実3', '事実4', '事実5', '事実6'],
  use_cases: [{ use_case: 'u', who: 'w' }],
  caveats: '',
  related_updates: [' 2026/10/a ', '2026/11/self', '2026/10/a', '2026/10/b', '2026/10/c', '2026/10/d'],
  confidence: 'high',
};

describe('persist', () => {
  it('S3 → インデックス → DynamoDB の順に保存し、related_updates を整える', async () => {
    const order: string[] = [];
    let ddbInput: any;
    let indexed: any;
    const res = await persist(
      {
        id: '2026/11/self',
        url: 'u',
        title: 'T',
        postedAt: '2026-11-21T00:00:00Z',
        bodyText: 'Body',
        harness: { Output: { Message: { Content: [{ Text: JSON.stringify(explanation) }] } }, Usage: { TotalTokens: 10 } },
      },
      {
        tableName: 't',
        bucketName: 'b',
        modelId: 'm',
        harnessArn: 'h',
        sendS3: (async () => void order.push('s3')) as any,
        sendDdb: (async (cmd: any) => {
          order.push('ddb');
          ddbInput = cmd.input;
        }) as any,
        indexer: {
          vectorBucketName: 'vb',
          indexName: 'i',
          invokeEmbedding: async (body: string) =>
            JSON.stringify({ embeddings: { float: JSON.parse(body).texts.map(() => Array(1024).fill(0)) } }),
          sendVectors: (async (cmd: any) => {
            order.push('vectors');
            indexed = cmd.input;
          }) as any,
        },
      },
    );
    expect(res).toEqual({ id: '2026/11/self', status: 'EXPLAINED' });
    expect(order).toEqual(['s3', 'vectors', 'ddb']);
    expect(ddbInput.ExpressionAttributeValues[':e'].related_updates).toEqual(['2026/10/a', '2026/10/b', '2026/10/c']);
    // facts は重要な順に並んでいる前提で、6 個目以降を落とす
    expect(ddbInput.ExpressionAttributeValues[':e'].facts).toEqual(['事実1', '事実2', '事実3', '事実4', '事実5']);
    expect(indexed.vectors[0].metadata.text_en).toContain('Body');
  });

  it('インデックスへの書き込みに失敗したら DynamoDB を更新せず IndexingError を投げる', async () => {
    let ddbCalled = false;
    await expect(
      persist(
        {
          id: 'x',
          url: 'u',
          title: 'T',
          postedAt: '2026-11-21T00:00:00Z',
          harness: { Output: { Message: { Content: [{ Text: JSON.stringify(explanation) }] } } },
        },
        {
          tableName: 't',
          bucketName: 'b',
          modelId: 'm',
          harnessArn: 'h',
          sendS3: (async () => {}) as any,
          sendDdb: (async () => void (ddbCalled = true)) as any,
          indexer: {
            vectorBucketName: 'vb',
            indexName: 'i',
            invokeEmbedding: async () => {
              throw new Error('throttled');
            },
            sendVectors: (async () => {}) as any,
          },
        },
      ),
    ).rejects.toMatchObject({ name: 'IndexingError' });
    expect(ddbCalled).toBe(false);
  });
});
