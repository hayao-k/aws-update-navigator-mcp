import { PutVectorsCommand, type S3VectorsClient } from '@aws-sdk/client-s3vectors';
import { embed, type InvokeModel } from './embedding';
import { buildIndexDoc, type IndexableUpdate } from './search-index';

/** PutVectors の 1 回あたりの上限は 500 件だが、ペイロードを小さく保つため控えめにする */
const PUT_BATCH = 100;

export class IndexingError extends Error {
  override name = 'IndexingError';
}

export interface IndexerDeps {
  vectorBucketName: string;
  indexName: string;
  sendVectors: S3VectorsClient['send'];
  invokeEmbedding: InvokeModel;
}

/** 記事を埋め込み、S3 Vectors に書き込む（同じキーは上書き＝冪等） */
export async function indexUpdates(updates: IndexableUpdate[], deps: IndexerDeps): Promise<number> {
  if (updates.length === 0) return 0;
  try {
    const docs = updates.map(buildIndexDoc);
    const vectors = await embed(
      docs.map((d) => d.embedText),
      'search_document',
      deps.invokeEmbedding,
    );
    for (let i = 0; i < docs.length; i += PUT_BATCH) {
      await deps.sendVectors(
        new PutVectorsCommand({
          vectorBucketName: deps.vectorBucketName,
          indexName: deps.indexName,
          vectors: docs.slice(i, i + PUT_BATCH).map((d, j) => ({
            key: d.key,
            data: { float32: vectors[i + j] },
            metadata: d.metadata,
          })),
        }),
      );
    }
    return docs.length;
  } catch (err) {
    throw new IndexingError(`Failed to index ${updates.length} update(s): ${String(err)}`);
  }
}
