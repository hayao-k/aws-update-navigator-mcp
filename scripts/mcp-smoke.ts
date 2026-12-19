/**
 * AgentCore Gateway（IAM 認証）の MCP エンドポイントに SigV4 署名付きで JSON-RPC を送り、動作を確認する。
 *
 * 使い方（cdk-outputs.json から Gateway の URL を読む）:
 *   AWS_PROFILE=<profile> AWS_REGION=ap-northeast-1 npx tsx scripts/mcp-smoke.ts [検索語]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Sha256 } from '@aws-crypto/sha256-js';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { SignatureV4 } from '@smithy/signature-v4';

const outputs = JSON.parse(readFileSync(join(__dirname, '..', 'cdk-outputs.json'), 'utf-8')).AwsUpdateNavigator2;
const gatewayUrl: string = Object.entries(outputs).find(([k]) => k.startsWith('ArchiveGatewayUrl'))?.[1] as string;
const region = process.env.AWS_REGION ?? 'ap-northeast-1';
const signer = new SignatureV4({ service: 'bedrock-agentcore', region, credentials: defaultProvider(), sha256: Sha256 });

let id = 0;
async function rpc(method: string, params: unknown) {
  const url = new URL(gatewayUrl);
  const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params });
  const signed = await signer.sign({
    method: 'POST',
    protocol: url.protocol,
    hostname: url.hostname,
    path: url.pathname,
    headers: { host: url.hostname, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body,
  });
  const res = await fetch(gatewayUrl, { method: 'POST', headers: signed.headers as Record<string, string>, body });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${text}`);
  // ストリーミング（SSE）で返る場合は data: 行から取り出す
  const json = text.trim().startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).pop() ?? '{}';
  return JSON.parse(json);
}

/** ツール結果（content[0].text に JSON 文字列が入っている）を取り出す */
function toolResult(res: any) {
  const text = res.result?.content?.[0]?.text;
  try {
    return text ? JSON.parse(text) : res;
  } catch {
    return text;
  }
}

async function main() {
  const query = process.argv[2] ?? 'マルチクラウドの監視';
  console.log(`gateway: ${gatewayUrl}`);
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-smoke', version: '0.0.1' } });

  const tools = await rpc('tools/list', {});
  console.log('tools:', tools.result?.tools?.map((t: any) => t.name));

  const search = toolResult(await rpc('tools/call', { name: 'archive___search_updates', arguments: { query, limit: 5 } }));
  console.log(`\nsearch_updates("${query}"):`);
  for (const r of search.results ?? []) console.log(`  - ${r.postedAt?.slice(0, 10)} ${r.title_ja ?? r.title}  [${r.id}]`);

  const recent = toolResult(await rpc('tools/call', { name: 'archive___list_recent', arguments: { days: 7, limit: 5 } }));
  console.log(`\nlist_recent(7 days): ${recent.count} items`);
  for (const r of recent.items ?? []) console.log(`  - ${r.postedAt?.slice(0, 10)} ${r.title_ja ?? r.title}`);

  const first = search.results?.[0]?.id;
  if (first) {
    const detail = toolResult(await rpc('tools/call', { name: 'archive___get_update', arguments: { id: first } }));
    console.log(`\nget_update(${first}): status=${detail.status}, explained=${!!detail.explanation}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
