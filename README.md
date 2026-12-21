<p align="center">
  <img src="docs/images/header.svg" alt="aws-update-navigator-mcp: AWS のアップデートを日本語で解説して Slack に投稿し、過去の解説を MCP サーバーとして検索できるようにします" width="100%">
</p>

AWS What's New を定期的に取得し、Amazon Bedrock AgentCore harness で日本語の解説（概要・アップデートからわかること・何ができるようになったか）を生成して Slack に投稿します。
解説はアーカイブし、AgentCore Gateway 経由の MCP サーバーとして検索・参照できるようにしています。
[hayao-k/aws-update-navigator](https://github.com/hayao-k/aws-update-navigator) の後継です。設計と経緯は [PLAN.md](PLAN.md) を参照してください。

## 主な機能

<p align="center">
  <img src="docs/images/features.svg" alt="主な機能: 遅れて掲載された記事も拾う、事実と推測を分けて解説、日英のハイブリッド検索、2 種類の認証で MCP を提供" width="100%">
</p>

## Slack への投稿

<p align="center">
  <img src="docs/images/slack-preview.svg" alt="Slack への投稿イメージ。チャンネルにはタイトルとリンク、スレッドには解説を投稿します" width="100%">
</p>

## 構成

<p align="center">
  <img src="docs/images/architecture.svg" alt="構成図: EventBridge Scheduler、Step Functions、AgentCore harness、Slack、S3 Vectors、DynamoDB、AgentCore Gateway、archive-tools（Lambda）" width="100%">
</p>

AWS のアイコンを使った詳しい図は [docs/architecture.drawio](docs/architecture.drawio)（draw.io 形式）にあります。

<details>
<summary>処理の流れ（テキスト版）</summary>

```
EventBridge Scheduler
  ├─ 30分ごと  {"lookbackHours": 168}   通常実行（7 日）
  └─ 毎日 4:15 JST {"lookbackHours": 720}  拾い直し（遅れて現れる記事用）
        ▼
  Step Functions (JSONata)
       ├─ Collect (Lambda)      What's New API から取得（失敗時は RSS）→ 未登録なら DynamoDB に PENDING 登録 → 処理分を claim
       └─ Map (並列3)
            ├─ LoadUpdate       DynamoDB GetItem
            ├─ Explain          bedrockagentcore:invokeHarness（AgentCore harness + AWS Knowledge MCP + アーカイブ検索）
            ├─ Persist (Lambda) JSON を検証し S3 → 検索インデックス（S3 Vectors）→ DynamoDB に保存（status=EXPLAINED）
            └─ MarkFailed       失敗時は FAILED（次回以降、最大3回まで再試行）
       └─ PostPending (Lambda)  EXPLAINED を掲載日時の古い順に Slack へ投稿（status=POSTED）

Claude Code など ──(SigV4: mcp-proxy-for-aws-cli)──▶ AgentCore Gateway（IAM 認証, MCP）
                                                      └─ archive-tools (Lambda)
                                                           ├─ search_updates  S3 Vectors のハイブリッド検索（意味 + BM25、日本語/英語）
                                                           ├─ get_update      DynamoDB から解説全文
                                                           └─ list_recent     DynamoDB から期間内の解説一覧
```

</details>

### 記事の status
```
SEEDED（初回登録のみ） 
PENDING ─▶ PROCESSING ─▶ EXPLAINED ─▶ POSTED
                │              │
                ▼              └─ 投稿失敗: EXPLAINED のまま次回再試行（最大 5 回、解説はやり直さない）
             FAILED（最大 3 回まで再解説）
```

| ディレクトリ | 内容 |
|---|---|
| `infra/` | CDK アプリ（`NavigatorStack` = Storage + ExplainerHarness + Pipeline）とシステムプロンプト |
| `functions/` | Lambda（TypeScript）。`shared/` に What's New クライアントと解説スキーマ |
| `test/` | vitest（取得処理・スキーマ・重複排除・CDK テンプレート） |

### 重複排除と取得範囲について
What's New の掲載日時（`postDateTime` / RSS の `pubDate`）は、実際に記事が現れる時刻より過去になることがあります。
2026-11 に直近 1000 件を実測した結果（登録日時 − 掲載日時）:

| ずれ | 件数 |
|---|---|
| 中央値 | 0.3 時間 |
| 48 時間超 | 22 件（2.2%） |
| 14 日超 | 4 件（0.4%） |
| 最大 | 約 26 日 |

そのため、新着かどうかは日時ではなく **URL パス（例: `2026/11/foo`）を ID にして** 判定します。
取得は 2 段構えです。30 分ごとの通常実行で直近 7 日を、1 日 1 回の拾い直しで直近 30 日を見直します。
登録済みかどうかは BatchGetItem でまとめて確認するので、範囲を広げても書き込みは新着の分しか発生しません。
新着ごとに `lagHours`（発見時刻 − 掲載日時）をログに出しているので、範囲が適切かは運用しながら確認できます。

## 前提
- Node.js 22 以上
- `ap-northeast-1` で CDK bootstrap 済みのアカウント
- Bedrock で `global.anthropic.claude-sonnet-5-5` を呼べること（`cdk.json` の `modelId` で変更可能）

## 使い方

```bash
npm ci
npm test          # 単体テスト + CDK テンプレートのテスト
npx cdk diff
npx cdk deploy
```

### 初回デプロイの手順
初回は、運用開始前から存在する記事を **解説せずに登録だけ** しておきます（seed）。
こうしないと、最初の拾い直しで過去 30 日分（約 470 件）がすべて新着として解説されます。

```bash
# 1. スケジュールを止めた状態でデプロイ
npx cdk deploy -c scheduleEnabled=false

# 2. 過去 30 日分を SEEDED として登録（解説はしない）
aws stepfunctions start-execution --state-machine-arn <StateMachineArn> --input '{"lookbackHours": 720, "seed": true}'

# 3. スケジュールを有効にしてデプロイ
npx cdk deploy
```

手動で通常実行を試すときは `--input '{"lookbackHours": 168}'` を渡します（省略時も 7 日）。
SEEDED の記事をあとから解説したい場合は、DynamoDB で `status` を `PENDING` に変更すると次の実行で処理されます。

### Slack の設定
1. [Slack API](https://api.slack.com/apps) で **Create New App → From a manifest** を選び、`slack-app-manifest.yaml` の内容を貼り付けて App を作成し、ワークスペースにインストールします（Bot Token Scope は `chat:write` のみ）。
2. 投稿先チャンネルに Bot を招待します（チャンネルで `/invite @AWS Update Navigator`）。
3. **Bot User OAuth Token**（`xoxb-...`）とチャンネル ID（チャンネル詳細の最下部にある `C...`）を Secrets Manager に設定します。
   トークンがチャット履歴やシェル履歴に残らないよう、ご自身のターミナルで実行してください。

   ```bash
   aws secretsmanager put-secret-value --profile <profile> --region ap-northeast-1 --secret-id aws-update-navigator2/slack --secret-string '{"botToken":"xoxb-...","channelId":"C..."}'
   ```

値が空のあいだは投稿を飛ばし、解説だけを続けます。設定すると、次の実行（30 分以内）から投稿が始まります。
トークンが無効、チャンネルに Bot がいないなどの設定の誤りは、ステートマシンの実行が失敗するので、実行履歴で確認できます。

### MCP（Claude Code から過去の解説を検索・参照する）
AgentCore Gateway を IAM 認証（SigV4）で公開しています。Claude Code からは、AWS 公式の SigV4 プロキシ
[`mcp-proxy-for-aws-cli`](https://github.com/aws/mcp-proxy-for-aws) を経由して接続します（[uv](https://docs.astral.sh/uv/) と Python 3.11 以上が必要）。
Gateway の URL は `cdk-outputs.json` の `ArchiveGatewayUrl...` です。

```bash
claude mcp add aws-updates --scope user -- uvx mcp-proxy-for-aws-cli@latest <GatewayUrl> --service bedrock-agentcore --region ap-northeast-1 --profile <profile>
```

| ツール | 内容 |
|---|---|
| `search_updates` | 日本語の解説と英語の原文を対象にしたハイブリッド検索（意味の近さ + キーワード）。サービス名・期間で絞り込める |
| `get_update` | 1 件の解説全文（概要・変更点・仮説・注意点）。未解説の記事は英語の原文を返す |
| `list_recent` | 期間内の解説一覧（新しい順）。期間（`since` / `until`）とサービス名の部分一致で絞り込める。期間内の件数（`total`）を返し、続きは `next_token` で取得する |

- 検索対象は、解説済みの記事に加えて、`SEEDED`（運用開始前の 30 日分）の記事も英語の原文で入っています。
- 動作確認: `AWS_PROFILE=<profile> AWS_REGION=ap-northeast-1 npx tsx scripts/mcp-smoke.ts "検索語"`
- 解説の試し出し（投稿・保存はしない）: `AWS_PROFILE=<profile> AWS_REGION=ap-northeast-1 npx tsx scripts/explain-preview.ts <記事 ID>`
- インデックスの作り直し: `AWS_PROFILE=<profile> AWS_REGION=ap-northeast-1 npx tsx scripts/reindex.ts`（同じキーは上書きされるので何度実行してもよい）
- **SSL 検査のある社内ネットワークで `CERTIFICATE_VERIFY_FAILED: Missing Authority Key Identifier` になるとき:**
  Python 3.13 以降は厳格な証明書チェック（`VERIFY_X509_STRICT`）が既定で有効で、AKI 拡張を持たないプロキシの CA 証明書を拒否します。
  `uvx --python 3.12 mcp-proxy-for-aws-cli@latest ...` のように Python 3.12 を指定し、社内 CA を `SSL_CERT_FILE` で信頼させてください。
- **ツールが読み込めない（「listing tools failed」など）とき:** まず SSO のセッション切れを疑ってください。プロキシは手元の認証情報で SigV4 署名するので、トークンが切れると接続はできてもツール一覧の取得に失敗します。
  `aws sso login --sso-session <session>`（またはプロファイルを指定して `aws sso login --profile <profile>`）で再ログインし、Claude Code の `/mcp` から `aws-updates` を再接続してください。

### MCP（OAuth で SaaS 型のクライアントから使う）
SigV4 を使えない SaaS 型の MCP クライアント向けに、Cognito の JWT で認証する Gateway をもう 1 つ用意しています（同じツールを提供）。
クライアントは MCP の認可仕様に従い、Gateway が返す保護リソースのメタデータ（RFC 9728）から Cognito を見つけ、
authorization code + PKCE（S256）でトークンを取ります。クライアントは事前登録です（Cognito の DCR は有効にしていません）。

| 項目 | 値（`cdk-outputs.json`） |
|---|---|
| MCP サーバーの URL | `ArchiveOAuthGatewayUrl...` |
| クライアント ID | `ArchiveMcpClientId...`（公開クライアント。シークレットなし） |
| スコープ | `openid email`（省略可） |
| リダイレクト URI | context の `mcpOAuthCallbackUrls` に指定したもの |

- OAuth 用 Gateway は、context の `mcpOAuthCallbackUrls` を指定したときだけ作成します。リダイレクト URI は環境ごとに異なるため `cdk.json` には書かず、Git の管理外の `cdk.context.json` に書きます。

  ```json
  {
    "mcpOAuthCallbackUrls": ["https://app.example.com/api/oauth2/callback"]
  }
  ```

  デプロイ時に `-c 'mcpOAuthCallbackUrls=["https://app.example.com/api/oauth2/callback"]'` で渡すこともできます（カンマ区切りも可）。
- 一度 OAuth 用 Gateway を作ったあとに `mcpOAuthCallbackUrls` を指定せずにデプロイすると、OAuth 用 Gateway と Cognito のクライアント・ドメインが削除され、ユーザープールはスタックの管理から外れて残ります。もう一度指定してデプロイすると新しいユーザープールが作られるため、ユーザーの作成とクライアント側の設定（クライアント ID など）をやり直すことになります。`cdk.context.json` を消したときや `cdk context --clear` を実行したときも同じなので、デプロイ前に `cdk diff` で確認してください。
- ユーザーはセルフサインアップ不可です。管理者が作成します（一時パスワードがメールで届き、初回ログイン時に変更します）。

  ```bash
  aws cognito-idp admin-create-user --profile <profile> --region ap-northeast-1 --user-pool-id <McpUserPoolId> --username <email> --user-attributes Name=email,Value=<email> Name=email_verified,Value=true --desired-delivery-mediums EMAIL
  ```
- 探索の確認（MCP の認可仕様どおりにメタデータをたどれるか）: `npx tsx scripts/oauth-discovery-check.ts`

### 設定（context）

`cdk.json` の context に既定値があります。`mcpOAuthCallbackUrls` だけは環境ごとの値なので、`cdk.context.json` か `-c` で指定します。

| キー | 既定値 | 説明 |
|---|---|---|
| `modelId` | `global.anthropic.claude-sonnet-5-5` | harness が使う Bedrock 推論プロファイル |
| `scheduleEnabled` | `true` | `false` にすると定期実行を止める（`-c scheduleEnabled=false`） |
| `scheduleRateMinutes` | `30` | 通常実行の間隔（分）。拾い直しは毎日 4:15 JST 固定 |
| `mcpOAuthCallbackUrls` | （なし） | OAuth 用 Gateway のクライアントのリダイレクト URI。指定しなければ OAuth 用 Gateway を作らない |

## 想定コスト（東京リージョン、2026-11-22 時点）

**通常月で約 15〜30 USD、re:Invent のある月で約 30〜55 USD** と見積もっています。ほぼすべてがモデルの利用料です。

### 前提
- **記事数:** 2026-10/11 の実績で 1 日あたり約 16 件（30 日で 468 件）。re:Invent 週は 1 日 100 件を超えることがある。
- **モデル:** `global.anthropic.claude-sonnet-5-5`（Global、Standard）。Pricing API で取得した単価は 100 万トークンあたり入力 $2.00、出力 $10.00、キャッシュ読み取り $0.10、キャッシュ書き込み $2.50。
- **1 件あたりのトークン数:** 実測で合計 6,000〜19,000（うち出力 1,100〜1,600）。記事内のローンチブログやドキュメントを読んだり、アーカイブ検索を呼んだりすると、多くなる。

### 1 件あたり
| 項目 | 金額 | 計算 |
|---|---|---|
| モデル（Bedrock） | 約 $0.02〜0.05 | 実測トークン数。安全側に倒し、入力はすべてキャッシュなしの単価で計算 |
| AgentCore Runtime（harness の microVM） | 約 $0.005〜0.01 | CPU は I/O 待ちに課金されないので僅か。メモリは、アイドル状態からセッションが終了するまで課金される（1〜2 GB × 約 15 分 × $0.0169/GB 時間と仮定） |
| 埋め込み（Cohere Embed v4）・検索インデックスへの書き込み | < $0.001 | 1 件あたり約 1,000 トークン |
| **合計** | **約 $0.03〜0.06** | |

### 月額
| 項目 | 通常月（約 470 件） | re:Invent 月（約 900 件と仮定） |
|---|---|---|
| モデル + AgentCore Runtime | 約 $15〜28 | 約 $27〜54 |
| Step Functions（Standard） | < $1 | < $1 |
| Lambda / DynamoDB（オンデマンド + PITR）/ S3 / EventBridge Scheduler | < $1 | < $1 |
| CloudWatch Logs（保持 1 か月） | < $1 | < $1 |
| S3 Vectors（保存・検索）/ AgentCore Gateway / 検索時の埋め込み | < $1 | < $1 |

### 補足
- 何もない回（新着 0 件）の実行は Lambda 1 回と DynamoDB の読み取りだけなので、30 分ごとに動かしてもほぼ無料です。
- 30 日分の拾い直しは、登録済みかどうかを BatchGetItem で確認するだけです。書き込みとモデル呼び出しは新着が見つかったときだけ発生します。
- `SEEDED` の記事をまとめて解説する場合は、1 件あたり上記の単価がかかります（例: 468 件で約 $15〜28）。
- 実際の費用は、Cost Explorer（サービス別）、CloudWatch の GenAI Observability ダッシュボード、DynamoDB の `totalTokens` 属性で確認できます。数日動かしたら、この見積もりを実績で更新してください。
- 費用を抑える手段: harness の `idleRuntimeSessionTimeout` を短くする（メモリ課金の削減）、モデルを Haiku に切り替える（`cdk.json` の `modelId`）。

## 削除
`npx cdk destroy` で削除できますが、DynamoDB テーブルと S3 バケット（解説アーカイブ）は `RETAIN` のため残ります。不要なら手動で削除してください。

## ライセンス

[MIT License](LICENSE)
