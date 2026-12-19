/**
 * OAuth 用 Gateway に対して、MCP の認可仕様どおりに認可サーバーを探索できるかを確認する。
 *
 *   1. トークンなしで initialize を POST → 401 の WWW-Authenticate から resource_metadata を読む
 *   2. 保護リソースのメタデータ（RFC 9728）を取得し、resource が MCP の URL と一致するか確認する
 *   3. authorization_servers[0] を issuer とし、認可サーバーのメタデータ（RFC 8414 / OIDC）を候補順に取得する（issuer の完全一致）
 *   4. authorization_endpoint / token_endpoint があり、code_challenge_methods_supported に S256 があるか確認する
 *
 * 使い方: npx tsx scripts/oauth-discovery-check.ts [MCP の URL]（省略時は cdk-outputs.json の OAuth 用 Gateway）
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const outputs = JSON.parse(readFileSync(join(__dirname, '..', 'cdk-outputs.json'), 'utf-8')).AwsUpdateNavigator2;
const serverUrl: string =
  process.argv[2] ?? (Object.entries(outputs).find(([k]) => k.startsWith('ArchiveOAuthGatewayUrl'))?.[1] as string);

const trimmed = (u: URL) => u.pathname.replace(/\/+$/, '');
const normalize = (v: string) => {
  const u = new URL(v);
  return `${u.origin}${trimmed(u)}`;
};

let failed = false;
const check = (ok: boolean, label: string, detail?: unknown) => {
  console.log(`${ok ? 'OK  ' : 'NG  '} ${label}${detail === undefined ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
  if (!ok) failed = true;
  return ok;
};

async function getJson(url: string): Promise<Record<string, any> | undefined> {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, redirect: 'manual' });
  if (res.status !== 200) {
    console.log(`     - ${url} -> HTTP ${res.status}`);
    return undefined;
  }
  try {
    const j = JSON.parse(await res.text());
    return j && typeof j === 'object' && !Array.isArray(j) ? j : undefined;
  } catch {
    console.log(`     - ${url} -> not JSON`);
    return undefined;
  }
}

async function main() {
  console.log(`MCP server: ${serverUrl}\n`);

  // 1. トークンなしの initialize
  const init = await fetch(serverUrl, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'oauth-discovery-check', version: '0.0.1' } },
    }),
  });
  const wwwAuth = init.headers.get('www-authenticate') ?? '';
  check(init.status === 401, 'initialize without token returns 401', `HTTP ${init.status}`);
  console.log(`     WWW-Authenticate: ${wwwAuth}`);
  const m = /\bresource_metadata\s*=\s*(?:"([^"]*)"|([^\s,]+))/i.exec(wwwAuth);
  const resourceMetadataUrl = m?.[1] ?? m?.[2];
  check(!!resourceMetadataUrl, 'WWW-Authenticate has resource_metadata', resourceMetadataUrl);

  // 2. 保護リソースのメタデータ
  const u = new URL(serverUrl);
  const candidates = resourceMetadataUrl
    ? [resourceMetadataUrl]
    : [`${u.origin}/.well-known/oauth-protected-resource${trimmed(u)}`, `${u.origin}/.well-known/oauth-protected-resource`];
  let prm: Record<string, any> | undefined;
  for (const c of candidates) if ((prm = await getJson(c))) break;
  if (!check(!!prm, 'protected resource metadata found')) return;
  console.log(`     ${JSON.stringify(prm)}`);
  check(typeof prm!.resource === 'string' && normalize(prm!.resource) === normalize(serverUrl), 'resource matches MCP URL', prm!.resource);
  const issuer = Array.isArray(prm!.authorization_servers) ? prm!.authorization_servers[0] : undefined;
  if (!check(typeof issuer === 'string' && issuer !== '', 'authorization_servers[0] (issuer)', issuer)) return;

  // 3. 認可サーバーのメタデータ（RFC 8414 → OIDC の候補順。issuer は完全一致）
  const iu = new URL(issuer);
  const path = trimmed(iu);
  const asCandidates = path
    ? [
        `${iu.origin}/.well-known/oauth-authorization-server${path}`,
        `${iu.origin}/.well-known/openid-configuration${path}`,
        `${iu.origin}${path}/.well-known/openid-configuration`,
      ]
    : [`${iu.origin}/.well-known/oauth-authorization-server`, `${iu.origin}/.well-known/openid-configuration`];
  let asMeta: Record<string, any> | undefined;
  for (const c of asCandidates) {
    const j = await getJson(c);
    if (!j) continue;
    if (j.issuer !== issuer) {
      console.log(`     - ${c} -> issuer mismatch (${j.issuer})`);
      continue;
    }
    asMeta = j;
    console.log(`     - ${c} -> used`);
    break;
  }
  if (!check(!!asMeta, 'authorization server metadata with matching issuer')) return;

  // 4. エンドポイントと PKCE
  check(typeof asMeta!.authorization_endpoint === 'string', 'authorization_endpoint', asMeta!.authorization_endpoint);
  check(typeof asMeta!.token_endpoint === 'string', 'token_endpoint', asMeta!.token_endpoint);
  const methods = Array.isArray(asMeta!.code_challenge_methods_supported) ? asMeta!.code_challenge_methods_supported : [];
  check(methods.includes('S256'), 'code_challenge_methods_supported includes S256', asMeta!.code_challenge_methods_supported ?? '(missing)');
  console.log(`     scopes_supported (PRM): ${JSON.stringify(prm!.scopes_supported ?? [])}`);

  console.log(failed ? '\nRESULT: NG (MCP クライアントの探索は失敗する)' : '\nRESULT: OK (MCP クライアントは認可サーバーを探索できる)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
