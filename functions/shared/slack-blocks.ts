import { normalizeExplanation, type StoredExplanation } from './schema';

/** 投稿に必要な記事情報（DynamoDB の Updates アイテムの一部） */
export interface PostableUpdate {
  id: string;
  url: string;
  title: string;
  postedAt: string;
  discoveredAt?: string;
  /** 新旧どちらの形式もありうる（表示時に新形式へそろえる） */
  explanation: StoredExplanation;
  modelId?: string;
  /** related_updates の記事（投稿時に DynamoDB から引いたもの） */
  related?: Array<{ url: string; title: string }>;
}

export interface SlackMessage {
  /** 通知・検索用のプレーンテキスト */
  text: string;
  blocks: unknown[];
}

/** Slack の section ブロックの text 上限は 3000 文字 */
const SECTION_MAX = 3000;

/** mrkdwn の制御文字（& < >）をエスケープする。リンク記法を壊さないため。 */
export function escapeMrkdwn(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function truncate(s: string, max = SECTION_MAX): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function section(markdown: string) {
  return { type: 'section', text: { type: 'mrkdwn', text: truncate(markdown) } };
}

/** ISO 日時を「2026/11/21 10:58 JST」の形にする */
export function formatJst(iso: string): string {
  const d = new Date(Date.parse(iso) + 9 * 3_600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} JST`;
}

/** チャンネルに流す親メッセージ（流し読み用: タイトル・リンク・対象サービス・掲載日時） */
export function buildParentMessage(u: PostableUpdate): SlackMessage {
  const e = normalizeExplanation(u.explanation);
  const meta = [`:calendar: ${formatJst(u.postedAt)}`, `:label: ${e.services.map(escapeMrkdwn).join(', ')}`];
  return {
    text: `${e.title_ja} ${u.url}`,
    blocks: [
      section(`*<${u.url}|${escapeMrkdwn(e.title_ja)}>*\n${escapeMrkdwn(u.title)}`),
      { type: 'context', elements: meta.map((m) => ({ type: 'mrkdwn', text: truncate(m) })) },
    ],
  };
}

/**
 * スレッドに付ける解説。記事からわかる事実（アップデートからわかること）と、
 * そこから推測したこと（何ができるようになったか）を分けて表示する。
 */
export function buildThreadMessage(u: PostableUpdate): SlackMessage {
  const e = normalizeExplanation(u.explanation);
  const facts = e.facts.map((f) => `• ${escapeMrkdwn(f)}`).join('\n');
  const useCases = e.use_cases
    .map((c, i) => `${i + 1}. ${escapeMrkdwn(c.use_case)}（対象: ${escapeMrkdwn(c.who)}）`)
    .join('\n');

  const blocks: unknown[] = [
    section(`*:memo: 概要*\n${escapeMrkdwn(e.summary)}`),
    section(`*:pushpin: アップデートからわかること*\n${facts}`),
    section(`*:bulb: 何ができるようになったか*\n${useCases}`),
  ];
  if (e.caveats.trim()) {
    blocks.push(section(`*:warning: 注意点*\n${escapeMrkdwn(e.caveats)}`));
  }
  if (u.related?.length) {
    const links = u.related.map((r) => `• <${r.url}|${escapeMrkdwn(r.title)}>`).join('\n');
    blocks.push(section(`*:link: 関連する過去のアップデート*\n${links}`));
  }
  const confidenceLabel = { high: '高', medium: '中', low: '低' }[e.confidence];
  blocks.push({
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: `解説の確度: ${confidenceLabel}  |  「何ができるようになったか」は記事からの推測です  |  Powered by Amazon Bedrock AgentCore${u.modelId ? ` (${escapeMrkdwn(u.modelId)})` : ''}`,
      },
    ],
  });
  return { text: truncate(`${e.title_ja}: ${e.summary}`, 1000), blocks };
}
