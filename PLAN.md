# aws-update-navigator2 実装計画

## 1. 目的と、v1 から変えること

| 項目 | v1 (aws-update-navigator) | v2 |
|---|---|---|
| トリガー | Slack RSS アプリの投稿 → Slack Events API | EventBridge Scheduler による定期ポーリング |
| データソース | Slack に流れた URL | What's New JSON API（RSS はフォールバック） |
| エージェント | Bedrock Agents + Lambda Action Group | Bedrock AgentCore harness |
| 出力 | スレッドに要約・利点・課題 | 概要 / 何が変わったか / 何ができるようになったか（仮説）/ 注意点 |
| 永続化 | なし | DynamoDB + S3（+ S3 Vectors） |
| 外部提供 | なし | AgentCore Gateway 経由の MCP サーバー（過去の解説を検索・参照） |

### 「一部しか投稿されない」原因の見立て（仮説）
- 2026-11-22 時点で RSS フィード (`/about-aws/whats-new/recent/feed/`) は **100件・約3日分**を返しており、フィード自体の取りこぼしは考えにくい。
- 一方、What's New の `pubDate` は実際の掲載時刻より**過去の時刻**（例: `18:00:00 GMT` ちょうど）になっていることが多い。
  Slack の RSS アプリが「前回チェック以降の pubDate」で新着判定していると、遅れて掲載された項目は**既読扱いでスキップ**される。
  掲載が集中した時に、1回のポーリングで投稿される件数に上限がかかる可能性もある。
- **裏付け（実測）:** 直近 1000 件で「登録日時 − 掲載日時」を測ると、48 時間超が 2.2%、14 日超が 0.4%、最大は約 26 日だった。
- **v2 での対策:** 時刻ではなく **記事 ID / URL をキーにした冪等な重複排除**（DynamoDB の条件付き書き込み）を使う。
  そのうえで **30 分ごとに 7 日分（当初は 48 時間分）、1 日 1 回 30 日分** を見直す 2 段構えにして、遅れて現れる記事も拾う。

### データソース
- 第一候補: `https://aws.amazon.com/api/dirs/items/search?item.directoryId=whats-new-v2&sort_by=item.additionalFields.postDateTime&sort_order=desc&size=100&item.locale=en_US`
  - `headline`, `headlineUrl`, `postBody`(HTML), `postDateTime`, `tags`（サービス・カテゴリ）が取れる。本文が入っているので**ページのスクレイピングは不要**。
  - 非公式 API なので、仕様が変わった時のために RSS パーサーをフォールバックとして実装しておく。

## 2. harness と Runtime のどちらを使うか

**結論: AgentCore harness を推奨する**（2026/06 GA、東京リージョン対応）。

理由:
1. **エージェントがやることが単純:** 「記事本文を読み、必要なら AWS ドキュメントを調べ、決まった JSON で解説を返す」だけ。独自のオーケストレーションループは要らない。
2. **決定的な処理はエージェントの外に出す:** 取得・重複排除・保存・Slack 投稿は Step Functions + Lambda に置く。LLM に任せる範囲を最小にすると、再実行も障害対応もしやすい。
3. **Step Functions とネイティブ連携:** `arn:aws:states:::bedrockagentcore:invokeHarness` を Distributed Map から直接呼べる。コンテナのビルドも ECR も不要。
4. **プロンプトやモデルの変更は設定変更だけ:** バージョンとエンドポイントによるロールバックや、Evaluations による A/B テストもそのまま使える。
5. **Runtime にはあとから移れる:** harness は Strands のコードにエクスポートできる。複雑になったら AgentCore Runtime に移す。

harness の制約と対処:
- Step Functions 連携では **最終メッセージのテキストしか返らない** → JSON だけを出力させ、後続の Lambda でスキーマ検証する。失敗したら 1 回だけ再生成する。
- 1 タスクあたり最大 15 分 → 1 記事 1 呼び出しなので問題ない。
- Runtime が必要になるのは、たとえば「記事ごとに複数エージェントで議論させる」「呼び出しの合間に独自の前処理を挟む」といった場合。現時点では不要。

## 3. アーキテクチャ

```
EventBridge Scheduler (30分ごと)
        │
        ▼
Step Functions (Standard)
  1. FetchUpdates (Lambda)      … What's New API から直近48h分を取得
  2. FilterNew (Lambda)         … DynamoDB に条件付き Put（status=PENDING）。新規分だけ返す
  3. Map (MaxConcurrency 3〜5)
     ├─ Explain: InvokeHarness  … 解説 JSON を生成
     ├─ Persist (Lambda)        … スキーマ検証 → DynamoDB / S3 保存、埋め込みを S3 Vectors へ
     ├─ (Phase4) RenderImage    … 解説カードを PNG 化して S3 へ
     └─ PostToSlack (Lambda)    … chat.postMessage（画像は files.uploadV2）→ status=POSTED
  4. 失敗時: status=FAILED + SNS 通知（次回の実行で再処理）

AgentCore harness "update-explainer"
  model : Claude（Bedrock / 東京リージョンのクロスリージョン推論プロファイル）
  tools : remote_mcp → AWS Knowledge MCP（ドキュメント・リージョン可用性の確認）
          agentcore_gateway → 自前 Gateway の get_update / search_updates（関連する過去アップデートの参照）

AgentCore Gateway "update-archive"（MCP サーバーとして外部に提供）
  inbound auth : AWS IAM（SigV4）  ※ 当面は自分専用。Claude Code からは mcp-proxy-for-aws-cli で接続する（6.3 参照）。
  target       : Lambda "archive-tools"
     - search_updates(query, service?, from?, to?, limit?)  … S3 Vectors によるセマンティック検索 + メタデータフィルタ
     - get_update(id | url)                                  … 解説の全文
     - list_recent(days?, since?, until?, service?, next_token?) … 期間内の一覧（total 付き）
```

### データモデル
- **DynamoDB `Updates`**
  - PK: `id`（whats-new の ID）
  - 属性: `url`, `title`, `postedAt`, `services[]`, `categories[]`, `status`(PENDING/EXPLAINED/POSTED/FAILED), `explanation`(JSON), `slackTs`, `modelId`, `harnessVersion`, `tokens`
  - GSI: `services#yyyy-mm` × `postedAt`（サービス別・期間別の一覧用）
- **S3:** 生の記事データ・解説 JSON・画像
- **S3 Vectors:** タイトル + 概要 + 仮説を Titan Text Embeddings V2 で埋め込んで格納（メタデータ: id, services, postedAt）

### 解説 JSON のスキーマ（harness の出力）
```json
{
  "title_ja": "…",
  "services": ["Amazon EC2"],
  "summary": "概要（3〜4文）",
  "what_changed": "以前との違い（Before/After）",
  "hypotheses": [
    {"use_case": "何ができるようになったか（仮説）", "who": "誰が嬉しいか", "rationale": "根拠"}
  ],
  "caveats": "リージョン・料金・制約など",
  "related_updates": ["過去の関連アップデートの id"],
  "confidence": "high|medium|low"
}
```
仮説は事実と区別して表示する（Slack 上でも「仮説」と明記する）。

## 4. Slack 連携
- v1 の Events API や署名検証は不要になり、**Bot Token（`chat:write`, `files:write`）だけで済む**。トークンは Secrets Manager に置く。
- 投稿形式（決定）: **1 アップデート 1 投稿**。親メッセージ =「タイトル（日本語）+ リンク + 対象サービス」、スレッド = 解説の Block Kit。チャンネルを眺めるだけで流し読みでき、詳細はスレッドで読める。
- 投稿先は v1 とは別の新しいチャンネルにする。v1 と並行して動かしても干渉しない。
- レート制限（1 チャンネルあたり約 1 件/秒）に合わせて Map の並列度を抑え、Lambda 側でも `Retry-After` に従ってリトライする。
- **re:Invent 対策:** 1 日に数百件出る週もあるが、ダイジェストにはせず 1 件ずつ投稿する。並列度の上限とリトライで流量を調整し、処理しきれなかった分は次回の実行に持ち越す（status=PENDING のまま残す）。

## 5. フェーズ分け

| Phase | 内容 | 完了条件 |
|---|---|---|
| 0 | 土台: CDK プロジェクト、DynamoDB、S3、Secrets | `cdk deploy` が成功する |
| 1 | 取得・重複排除・harness による解説・保存（Slack なし） | 24 時間分が DynamoDB に揃い、RSS と照合して取りこぼしがない |
| 2 | Slack 投稿 + 失敗時の再処理 + 初回シード（デプロイ前の分は投稿せず保存のみ） | テストチャンネルで 1 日運用して欠落・重複がない |
| 3 | Gateway による MCP 提供（search/get/list）+ IAM 認証 + harness からの関連アップデート参照 | Claude Code から「先週の EC2 関連アップデート」を検索できる |
| 4 | 画像カード（HTML テンプレート → Lambda コンテナ上の Playwright で PNG 化。AI 画像生成は使わない） | スレッドに画像とテキストの両方が付く |
| 5 | 運用: Observability ダッシュボード、Evaluations によるプロンプト改善、コストアラーム | — |

### 画像について
- 画像にするとチャンネルで目を引くが、**検索やコピーができない**。テキスト（Block Kit）を正にし、画像は補助と位置付ける。
- 生成 AI ではなく HTML/CSS テンプレートから描画する。文字化けや誤情報が混ざらず、見た目もぶれない。

## 6. リポジトリ構成（案）
```
aws-update-navigator2/
├─ infra/                 # CDK (TypeScript)
│   ├─ bin/app.ts
│   ├─ lib/pipeline-stack.ts   # Scheduler, Step Functions, Lambda, DynamoDB, S3
│   ├─ lib/agent-stack.ts      # AWS::BedrockAgentCore::Harness, Gateway
│   └─ prompts/explainer.md    # システムプロンプト
├─ functions/             # Lambda (TypeScript / Node.js 22, NodejsFunction + esbuild でバンドル)
│   ├─ fetch-updates/  filter-new/  persist/  post-slack/  render-image/  archive-tools/
│   └─ shared/ (schema.ts [zod], slack-blocks.ts, whats-new-client.ts)
├─ test/                  # vitest: schema・重複排除・Block Kit の単体テスト、取得処理の録画テスト
├─ package.json           # npm workspaces でまとめる
└─ PLAN.md
```
- IaC だけでなく **Lambda も TypeScript で統一する**。型（解説のスキーマなど）を CDK・Lambda・テストで共有できる。
- 画像の描画（Phase 4）は Playwright を使う Lambda コンテナイメージにする。

## 6.1 Phase 0/1 の実装メモ（2026-11-22）
- スタックは 1 つ（`AwsUpdateNavigator2`）にまとめ、Construct で `Storage` / `ExplainerHarness` / `Pipeline` に分けた（6 章の 2 スタック案から変更）。
- CDK に InvokeHarness の L2 タスクがないため、`sfn.CustomState` + JSONata で記述している。
- 重複排除のキーは URL パス（`YYYY/M[M]/slug[/more]`）。API の ID と RSS の guid は体系が違うため。
- 取得範囲: 通常 7 日（30 分ごと。2026-11-23 に 48h から変更）+ 拾い直し 30 日（毎日 4:15 JST）。範囲は実行入力 `lookbackHours` で渡す。
  変更のきっかけ: 「CloudWatch Query Studio now supports saved queries」が掲載日時の約 53 時間後に現れ、48h の通常実行では拾えなかった。
  登録済みは BatchGetItem で先に除外する。新着ごとに `lagHours` をログ出力する。
- 初回 seed: `{"seed": true}` で実行すると `SEEDED` として登録だけ行う。運用開始前の記事が解説・投稿されるのを防ぐ。
- URL の形式は `YYYY/M[M]/slug[/more]` まで許容する（実データに月 1 桁・階層ありの URL があった）。
  変換できない記事はログに警告を出し、ページングの打ち切りは API の生の件数で判定する。
- What's New API の取得は、接続エラー・429・5xx のとき最大 3 回再試行する。
- 二重処理の防止: claim 時に `PROCESSING` + `leaseUntil`（60 分）を条件付き更新で設定する。リースが切れたものだけ再 claim する。
- 解説 JSON の検証に失敗したら `FAILED` にして、次回以降に再試行する（最大 3 回）。2 章で書いた「1 回だけ再生成」は、この再試行で代替した。
- Slack の Bot Token 用 Secret は Phase 2 で作成する（Phase 0 からは外した）。

## 6.2 Phase 2 の実装メモ（2026-11-23）
- 投稿は解説の Map から切り離し、ステートマシンの最後の `PostPending` Lambda で、毎回 EXPLAINED を掲載日時の古い順に投稿する。
  投稿の順序と Slack のレート制限（約 1 件/秒）を 1 か所で扱え、投稿に失敗しても解説（モデル代）はやり直さない。
- 二重投稿の防止: 投稿用リース（`postLeaseUntil`、15 分）を条件付き更新で取る。親メッセージを投稿したらすぐ `slackTs` を保存し、
  スレッドだけ失敗した場合は次回スレッドだけ投稿する。
- エラーの扱い: 設定の誤り（`invalid_auth`、`not_in_channel` など）は試行回数に数えず、実行を失敗させる。記事固有のエラーは最大 5 回再試行する。
- Bot Token とチャンネル ID は Secrets Manager（`aws-update-navigator2/slack`）。CDK では空の値で作成し、値はデプロイ後に設定する。
- 必要な Bot Token Scope は `chat:write` のみ（画像を投稿する Phase 4 で `files:write` を追加する）。
- 掲載日時から 48 時間以上遅れて見つかった記事には、親メッセージに注記を付ける（6.5 で削除）。

## 6.3 Phase 3 の実装メモ（2026-11-23）
- **検索ストア: S3 Vectors（ハイブリッド検索）を採用。** DynamoDB のベクトル検索も検討したが、次の理由で S3 Vectors にした。
  - 検索語にサービス名・インスタンスタイプ・API 名などの固有名詞が多く、キーワード一致（BM25）が効くハイブリッド検索が向いている。
    DynamoDB のベクトル検索はベクトルだけで、全文検索には OpenSearch への zero-ETL 連携が必要になる。
  - S3 Vectors は全文検索に日本語（`ja`）と英語（`en`）のアナライザーがあり、日本語の解説と英語の原文を別々のフィールドとして検索できる。
  - DynamoDB の利点（同じテーブルに入るので同期が不要）は、Persist で「S3 → インデックス → DynamoDB」の順に書く設計で補う
    （EXPLAINED にするのを最後にしているので、「解説済みなのに検索できない」状態にならない）。インデックスは scripts/reindex.ts で作り直せる。
- 埋め込みは Cohere Embed v4（`global.cohere.embed-v4:0`、1024 次元）。保存時は `search_document`、検索時は `search_query` で埋め込む。
- インデックス: キーは記事 ID。全文検索は `text_ja`（解説、ja）と `text_en`（原題 + 本文、en）。フィルタは `services` / `postedAt`（エポック秒）/ `explained`。
  `SEEDED` の記事も英語の原文で入れている。S3 Vectors は空の配列を受け付けないため、空のフィールドは省く。
  全文検索の設定は `CfnIndex` の `metadataConfiguration.textSearchConfigurations` で指定する（型は CDK 2.279.0 で追加された。2.278 では `addPropertyOverride` で指定していた）。
  ベクトルバケット名は `aws` で始められない（予約済み）。
- **MCP の認証: Cognito ではなく IAM（SigV4）にした。** 当面は自分専用なので、既存の SSO の認証情報をそのまま使える。
  Claude Code からは `mcp-proxy-for-aws-cli` で接続する。チームに公開するときに Cognito（OAuth）を検討する。
- harness にもアーカイブの `search_updates` だけを許可し、直接関連する過去のアップデートを `related_updates` に入れさせる。
  Slack のスレッドに「関連する過去のアップデート」としてリンクを表示する。

## 6.4 OAuth 用 Gateway（2026-11-23）
- SigV4 を使えない SaaS 型の AI エージェントから使うため、Cognito の JWT で認証する Gateway を追加した。
  IAM 認証の Gateway（Claude Code 用）は残し、同じ archive-tools Lambda をターゲットにする（Gateway の認証方式は 1 つだけのため）。
- 接続する MCP クライアントの要件:
  authorization code + PKCE（S256 必須）、事前登録クライアント（DCR なし、client_secret_post）、
  RFC 9728 の保護リソースのメタデータから認可サーバーを探索（resource の一致・issuer の完全一致・S256 の公開を確認）、
  RFC 8707 の resource を認可・トークンの両リクエストに付ける、redirect_uri は環境ごとに異なるため、context の `mcpOAuthCallbackUrls`（`cdk.context.json` または `-c`）で渡す。
- Cognito: マネージドログイン（resource binding に必要）、セルフサインアップ無効、公開クライアント（シークレットなし）+ PKCE。
- 検証: scripts/oauth-discovery-check.ts で、MCP の認可仕様どおりの探索ができることを確認した
  （Gateway は 401 + WWW-Authenticate の resource_metadata を返し、Cognito のメタデータに code_challenge_methods_supported: ["S256"] がある）。
- **つまずいた点: resource binding にはリソースサーバーの登録が必要。** 初回の接続はトークン交換で `invalid_grant` になった。
  検証用クライアントで切り分けた結果（2026-11-23）:
  認可リクエストに resource を付けると、トークンリクエストの resource の有無にかかわらず invalid_grant。resource を付けなければ成功。
  Gateway の URL を識別子にしたリソースサーバーを登録すると、resource を両方に付けても成功し、アクセストークンの aud に Gateway の URL が入る
  （スコープは openid email のままでよい）。そこでリソースサーバーを CDK で作るようにした。
- 確認済み（2026-11-23）: 実際のクライアントから、認可・トークン取得・ツール呼び出しまで成功した。aud に Gateway の URL が入ったトークンも Gateway は受け付ける。

## 6.5 解説の形式の見直し（2026-11-23、Slack の実際の投稿へのフィードバック）
- 事実と推測を分けた。スキーマを `what_changed` / `hypotheses`（根拠つき）から、`facts`（記事とドキュメントの事実のみ、重要な順に最大 5 個）と
  `use_cases`（推測。事実の言い換えにしない。根拠は書かない）に変更。`caveats` は最重要の 1〜2 文だけ。
- Slack: 見出しは「アップデートからわかること」「何ができるようになったか」（「（仮説）」は付けない）。親メッセージの遅延の注記は削除。
- 記事内のローンチブログ・ドキュメントのリンクを、AWS Knowledge MCP の read_documentation で最大 2 ページ読むようにした（トークン数は 1 件 2 万弱）。
- 旧形式で保存済みの解説は normalizeExplanation で新形式にそろえて表示・検索する。

## 7. 決定事項（2026-11-22）
1. リージョン: **東京 (ap-northeast-1)**
2. 言語: **TypeScript**（CDK と Lambda の両方）
3. Slack: **1 アップデート 1 投稿**（親メッセージ + スレッド）
4. MCP: **当面は自分専用**（2026-11-23 に認証を Cognito から IAM に変更。6.3 参照）
5. v1 との並行運用: 投稿先チャンネルを分けるので、移行期間は特に決めない
6. フェーズ順（2026-11-23 変更）: MCP 提供を Phase 3、画像カードを Phase 4 に入れ替え。MCP のほうが価値が高く（解説が溜まるほど有用、re:Invent 中に検索できる）、Docker のビルド環境も不要なため
