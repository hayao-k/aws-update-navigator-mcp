/**
 * 1 件の記事を harness で解説し、使ったツールと解説（Slack のスレッドでの見え方）を表示する。
 * DynamoDB・S3・Slack には何も書き込まない（プロンプトを調整するときの確認用）。
 *
 * 使い方:
 *   AWS_PROFILE=<profile> AWS_REGION=ap-northeast-1 npx tsx scripts/explain-preview.ts 2026/11/some-slug
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BedrockAgentCoreClient, InvokeHarnessCommand } from '@aws-sdk/client-bedrock-agentcore';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { parseExplanation } from '../functions/shared/schema';
import { buildParentMessage, buildThreadMessage } from '../functions/shared/slack-blocks';

/** infra/lib/pipeline.ts の Explain ステート（JSONata）と同じ形のプロンプト */
function buildPrompt(item: { title: string; url: string; postedAt: string; bodyText: string }): string {
  return (
    `<article>\n<title>${item.title}</title>\n<url>${item.url}</url>\n<posted_at>${item.postedAt}</posted_at>\n` +
    `<body>\n${item.bodyText}\n</body>\n</article>\n\n` +
    'Explain the article above in Japanese and output only the specified JSON object.'
  );
}

/** Block Kit の section / context をプレーンテキストにする（確認用） */
function blocksToText(blocks: unknown[]): string {
  return (blocks as Array<{ text?: { text: string }; elements?: Array<{ text: string }> }>)
    .map((b) => b.text?.text ?? b.elements?.map((e) => e.text).join('  ') ?? '')
    .join('\n\n');
}

async function main() {
  const id = process.argv[2];
  if (!id) throw new Error('usage: npx tsx scripts/explain-preview.ts <id>');
  const outputs = JSON.parse(readFileSync(join(__dirname, '..', 'cdk-outputs.json'), 'utf-8')).AwsUpdateNavigator2;

  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const { Item: item } = await ddb.send(new GetCommand({ TableName: outputs.UpdatesTableName, Key: { id } }));
  if (!item) throw new Error(`not found: ${id}`);

  const client = new BedrockAgentCoreClient({});
  const started = Date.now();
  const res = await client.send(
    new InvokeHarnessCommand({
      harnessArn: outputs.HarnessArn,
      runtimeSessionId: randomUUID(),
      messages: [{ role: 'user', content: [{ text: buildPrompt(item as any) }] }],
    }),
  );

  // ストリームから、アシスタントの最終テキスト・ツール呼び出し・トークン数を集める
  const texts: string[] = [];
  const tools: Array<{ name: string; input: string }> = [];
  let role = '';
  let totalTokens = 0;
  for await (const ev of res.stream ?? []) {
    const e = ev as any;
    if (e.messageStart) {
      role = e.messageStart.role;
      if (role === 'assistant') texts.push('');
    } else if (e.contentBlockStart?.start?.toolUse) {
      tools.push({ name: e.contentBlockStart.start.toolUse.name, input: '' });
    } else if (e.contentBlockDelta?.delta && role === 'assistant') {
      const d = e.contentBlockDelta.delta;
      if (typeof d.text === 'string') texts[texts.length - 1] += d.text;
      if (d.toolUse?.input) tools[tools.length - 1].input += d.toolUse.input;
    } else if (e.metadata?.usage) {
      totalTokens += e.metadata.usage.totalTokens ?? 0;
    } else if (e.runtimeClientError || e.validationException || e.internalServerException) {
      throw new Error(JSON.stringify(e));
    }
  }

  console.log(`article: ${item.title}\n${item.url}\n`);
  console.log(`tools called (${tools.length}):`);
  for (const t of tools) console.log(`  - ${t.name} ${t.input.slice(0, 200)}`);
  console.log(`total tokens: ${totalTokens}, ${((Date.now() - started) / 1000).toFixed(1)}s\n`);

  const final = texts.filter((t) => t.trim()).pop() ?? '';
  const explanation = parseExplanation(final);
  const update = { id, url: item.url, title: item.title, postedAt: item.postedAt, explanation, modelId: item.modelId };
  console.log('----- Slack: parent -----');
  console.log(blocksToText(buildParentMessage(update).blocks));
  console.log('\n----- Slack: thread -----');
  console.log(blocksToText(buildThreadMessage(update).blocks));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
