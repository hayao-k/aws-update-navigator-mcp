import type { SlackMessage } from './slack-blocks';

/**
 * 設定の誤りを示すエラー。記事を変えても成功しないので、記事の試行回数は増やさずに実行全体を失敗させる。
 * https://docs.slack.dev/reference/methods/chat.postMessage#errors
 */
const CONFIG_ERRORS = new Set([
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'no_permission',
  'missing_scope',
  'not_in_channel',
  'channel_not_found',
  'is_archived',
  'org_login_required',
  'ekm_access_denied',
  'team_access_not_granted',
]);

export class SlackApiError extends Error {
  override name = 'SlackApiError';
  constructor(
    readonly error: string,
    readonly configError: boolean,
  ) {
    super(`Slack API error: ${error}`);
  }
}

/** global fetch と互換の最小インターフェース（テストで差し替える） */
export type HttpPost = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<{ status: number; text(): Promise<string>; headers: { get(name: string): string | null } }>;

export interface PostOptions {
  token: string;
  channel: string;
  threadTs?: string;
  httpPost?: HttpPost;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
}

/** chat.postMessage を呼び、投稿した ts を返す。429 は Retry-After に従って待ち、再試行する。 */
export async function postMessage(message: SlackMessage, opts: PostOptions): Promise<string> {
  const httpPost: HttpPost = opts.httpPost ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxRetries = opts.maxRetries ?? 3;
  const body = JSON.stringify({
    channel: opts.channel,
    thread_ts: opts.threadTs,
    text: message.text,
    blocks: message.blocks,
    unfurl_links: false,
    unfurl_media: false,
  });

  for (let attempt = 0; ; attempt++) {
    const res = await httpPost('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { Authorization: `Bearer ${opts.token}`, 'Content-Type': 'application/json; charset=utf-8' },
      body,
    });
    if (res.status === 429 || res.status >= 500) {
      if (attempt >= maxRetries) throw new SlackApiError(res.status === 429 ? 'ratelimited' : `http_${res.status}`, false);
      const retryAfter = Number(res.headers.get('retry-after') ?? '1');
      await sleep((Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 1) * 1000);
      continue;
    }
    const json = JSON.parse(await res.text()) as { ok: boolean; ts?: string; error?: string };
    if (!json.ok || !json.ts) {
      const error = json.error ?? 'unknown_error';
      throw new SlackApiError(error, CONFIG_ERRORS.has(error));
    }
    return json.ts;
  }
}
