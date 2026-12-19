/**
 * Updates テーブルの status 遷移:
 *   PENDING ──claim──▶ PROCESSING ──persist──▶ EXPLAINED ──(Phase 2)──▶ POSTED
 *                          │
 *                          └─ 失敗 ──▶ FAILED ──claim (attempts < MAX)──▶ PROCESSING
 * PROCESSING のまま leaseUntil を過ぎたもの（実行が途中で止まった等）は再 claim できる。
 *
 * SEEDED: 初回登録（seed モード）で、運用開始前から存在した記事として登録しただけのもの。解説も投稿もしない。
 *         あとから解説したくなったら PENDING に変更すれば処理対象になる。
 */
export const Status = {
  Seeded: 'SEEDED',
  Pending: 'PENDING',
  Processing: 'PROCESSING',
  Explained: 'EXPLAINED',
  Failed: 'FAILED',
  Posted: 'POSTED',
} as const;

export type Status = (typeof Status)[keyof typeof Status];

export const STATUS_INDEX = 'byStatus';
