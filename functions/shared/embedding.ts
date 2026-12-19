import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';

/** Cohere Embed v4（多言語対応）。日本語の解説と英語の原文を同じベクトル空間に置ける */
export const EMBEDDING_MODEL_ID = 'global.cohere.embed-v4:0';
export const EMBEDDING_DIMENSION = 1024;
/** Cohere Embed の 1 リクエストあたりのテキスト数の上限 */
const MAX_TEXTS_PER_REQUEST = 96;

/** 保存するドキュメントは search_document、検索クエリは search_query で埋め込む（Cohere の推奨） */
export type EmbeddingInputType = 'search_document' | 'search_query';

export type InvokeModel = (body: string) => Promise<string>;

export class EmbeddingError extends Error {
  override name = 'EmbeddingError';
}

export function bedrockInvoker(client = new BedrockRuntimeClient({}), modelId = EMBEDDING_MODEL_ID): InvokeModel {
  return async (body) => {
    const res = await client.send(
      new InvokeModelCommand({ modelId, body, contentType: 'application/json', accept: 'application/json' }),
    );
    return new TextDecoder().decode(res.body);
  };
}

export async function embed(texts: string[], inputType: EmbeddingInputType, invoke: InvokeModel): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += MAX_TEXTS_PER_REQUEST) {
    const batch = texts.slice(i, i + MAX_TEXTS_PER_REQUEST);
    const raw = await invoke(
      JSON.stringify({
        texts: batch,
        input_type: inputType,
        embedding_types: ['float'],
        output_dimension: EMBEDDING_DIMENSION,
      }),
    );
    const vectors = (JSON.parse(raw) as { embeddings?: { float?: number[][] } }).embeddings?.float;
    if (!vectors || vectors.length !== batch.length || vectors.some((v) => v.length !== EMBEDDING_DIMENSION)) {
      throw new EmbeddingError(`Unexpected embedding response for ${batch.length} texts`);
    }
    out.push(...vectors);
  }
  return out;
}
