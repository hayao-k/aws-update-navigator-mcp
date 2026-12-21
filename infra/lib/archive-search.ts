import { CfnOutput, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import {
  Gateway,
  GatewayAuthorizer,
  SchemaDefinitionType as T,
  ToolSchema,
  type ToolDefinition,
} from 'aws-cdk-lib/aws-bedrockagentcore';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import { CfnIndex, CfnVectorBucket } from 'aws-cdk-lib/aws-s3vectors';
import { Construct } from 'constructs';
import { EMBEDDING_DIMENSION, EMBEDDING_MODEL_ID } from '../../functions/shared/embedding';
import { SEARCH_INDEX } from '../../functions/shared/search-index';

export const VECTOR_INDEX_NAME = 'updates';

export interface OAuthGatewayProps {
  /** OAuth クライアント（SigV4 を使えない MCP クライアント）の redirect_uri */
  callbackUrls: string[];
}
export const GATEWAY_TARGET_NAME = 'archive';

/**
 * archive-tools Lambda が提供する MCP ツールの定義（IAM 用・OAuth 用の両方の Gateway で共有する）。
 * 注意: ツールの説明はテンプレートに入るため英語で書く（CloudFormation は日本語を文字化けさせる）
 */
const ARCHIVE_TOOLS: ToolDefinition[] = [
  {
    name: 'search_updates',
    description:
      'Search past AWS What\'s New updates and their Japanese explanations. ' +
      'Hybrid search: semantic similarity plus keyword (BM25) matching over the Japanese explanations and the English originals, ' +
      'so both natural-language questions and exact names (service names, instance types, API names) work. ' +
      'Covers updates since late October 2026. Returns ids and summaries; call get_update for the full explanation.',
    inputSchema: {
      type: T.OBJECT,
      properties: {
        query: { type: T.STRING, description: 'Search text in Japanese or English, e.g. "Lambda streaming response" or "EKS Auto Mode".' },
        services: {
          type: T.ARRAY,
          items: { type: T.STRING },
          description: 'Optional exact-match filter by official AWS service names, e.g. ["AWS Lambda", "Amazon EC2"].',
        },
        since: { type: T.STRING, description: 'Optional lower bound of the posting date. ISO 8601; a date-only value (YYYY-MM-DD) is a day in JST.' },
        until: { type: T.STRING, description: 'Optional upper bound of the posting date (inclusive). ISO 8601; a date-only value is a day in JST.' },
        limit: { type: T.INTEGER, description: 'Maximum number of results (1-30, default 10).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_update',
    description:
      'Get the full Japanese explanation of one AWS update: summary, facts stated in the announcement, inferred use cases, and caveats. ' +
      'If the update has not been explained, returns the original English text instead.',
    inputSchema: {
      type: T.OBJECT,
      properties: {
        id: { type: T.STRING, description: 'Update id such as "2026/11/some-slug" (from search_updates or list_recent), or a full What\'s New URL.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'list_recent',
    description:
      'List explained AWS updates posted in a period, newest first, optionally filtered by service. ' +
      'Without since/until it lists the last 7 days. The response has total (the number of matching updates in the period) ' +
      'and, when more items remain, next_token. Use total to answer "how many" questions without listing every item.',
    inputSchema: {
      type: T.OBJECT,
      properties: {
        days: { type: T.INTEGER, description: 'How many days back from until (or now) to list (1-90, default 7). Ignored when since is given.' },
        since: { type: T.STRING, description: 'Optional start of the posting date. ISO 8601; a date-only value (YYYY-MM-DD) is a day in JST.' },
        until: { type: T.STRING, description: 'Optional end of the posting date (inclusive). ISO 8601; a date-only value is a day in JST.' },
        service: { type: T.STRING, description: 'Optional case-insensitive substring match on service names, e.g. "lambda".' },
        limit: { type: T.INTEGER, description: 'Maximum number of items per call (1-100, default 30).' },
        next_token: { type: T.STRING, description: 'Optional. Pass next_token from the previous response with the same other arguments to get the next items.' },
      },
    },
  },
];

/**
 * 過去の解説を検索するための S3 Vectors インデックス（ハイブリッド検索）と、
 * それを MCP ツールとして提供する AgentCore Gateway（IAM 認証）。
 */
export class ArchiveSearch extends Construct {
  readonly vectorBucketName: string;
  readonly indexName = VECTOR_INDEX_NAME;
  readonly indexArn: string;
  gateway?: Gateway;

  constructor(scope: Construct, id: string) {
    super(scope, id);

    // CfnVectorBucket は名前を GetAtt で返さないため、名前を明示する（アカウント・リージョン内で一意）。
    // "aws" で始まる名前は予約されていて作成できない
    const vectorBucketName = `update-navigator2-archive-${Stack.of(this).account}`;
    const bucket = new CfnVectorBucket(this, 'VectorBucket', { vectorBucketName });
    bucket.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const index = new CfnIndex(this, 'Index', {
      vectorBucketArn: bucket.attrVectorBucketArn,
      indexName: VECTOR_INDEX_NAME,
      dataType: 'float32',
      dimension: EMBEDDING_DIMENSION,
      distanceMetric: 'cosine',
      metadataConfiguration: {
        nonFilterableMetadataKeys: [...SEARCH_INDEX.nonFilterableKeys],
        textSearchConfigurations: SEARCH_INDEX.textSearch.map((t) => ({
          metadataKey: t.metadataKey,
          language: t.language,
        })),
      },
    });
    index.applyRemovalPolicy(RemovalPolicy.RETAIN);

    this.vectorBucketName = vectorBucketName;
    this.indexArn = index.attrIndexArn;
  }

  /** インデックスへの書き込み（埋め込みモデルの呼び出しを含む）を許可する */
  grantWrite(grantee: iam.IGrantable) {
    iam.Grant.addToPrincipal({ grantee, actions: ['s3vectors:PutVectors'], resourceArns: [this.indexArn] });
    this.grantEmbedding(grantee);
  }

  /** 検索を許可する。queryTexts・フィルタ・メタデータ取得には GetVectors も必要 */
  grantSearch(grantee: iam.IGrantable) {
    iam.Grant.addToPrincipal({
      grantee,
      actions: ['s3vectors:QueryVectors', 's3vectors:GetVectors'],
      resourceArns: [this.indexArn],
    });
    this.grantEmbedding(grantee);
  }

  private grantEmbedding(grantee: iam.IGrantable) {
    const { region, account } = Stack.of(this);
    const base = EMBEDDING_MODEL_ID.replace(/^(global|jp|apac|us|eu)\./, '');
    iam.Grant.addToPrincipal({
      grantee,
      actions: ['bedrock:InvokeModel'],
      resourceArns: [
        `arn:aws:bedrock:${region}:${account}:inference-profile/${EMBEDDING_MODEL_ID}`,
        `arn:aws:bedrock:*::foundation-model/${base}`,
      ],
    });
  }

  /** archive-tools Lambda を MCP ツールとして公開する Gateway を作る */
  addGateway(toolsFunction: IFunction): Gateway {
    const gateway = new Gateway(this, 'Gateway', {
      gatewayName: 'aws-update-archive',
      description: 'MCP tools to search and read past AWS What\'s New explanations (aws-update-navigator2)',
      // 当面は自分専用。AWS の認証情報（SSO）で SigV4 署名して呼ぶ。Claude Code からは mcp-proxy-for-aws-cli を使う
      authorizerConfiguration: GatewayAuthorizer.usingAwsIam(),
    });

    gateway.addLambdaTarget('ArchiveTools', {
      gatewayTargetName: GATEWAY_TARGET_NAME,
      description: 'Search and read the archive of explained AWS updates',
      lambdaFunction: toolsFunction,
      toolSchema: ToolSchema.fromInline(ARCHIVE_TOOLS),
    });

    new CfnOutput(this, 'GatewayUrl', { value: gateway.gatewayUrl ?? '' });
    this.gateway = gateway;
    return gateway;
  }

  /**
   * SigV4 を使えない SaaS 型の MCP クライアント向けに、OAuth（Cognito の JWT）で認証する Gateway を作る。
   * IAM 認証の Gateway とは別に作り、同じ archive-tools Lambda をターゲットにする（Gateway の認証方式は 1 つだけのため）。
   *
   * クライアントは MCP の認可仕様に従い、Gateway が返す保護リソースのメタデータ（RFC 9728）から Cognito を見つけ、
   * authorization code + PKCE（S256）でトークンを取る。クライアントは事前登録（DCR は使わない）。
   */
  addOAuthGateway(toolsFunction: IFunction, props: OAuthGatewayProps): Gateway {
    const { account, region } = Stack.of(this);

    // 当面は自分 1 人だけが使う。セルフサインアップは無効にし、ユーザーは管理者が作る
    const userPool = new cognito.UserPool(this, 'McpUserPool', {
      userPoolName: 'aws-update-archive-mcp',
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // RFC 8707 の resource binding はマネージドログインでのみ使える。
    // Cognito のドメインのプレフィックスには "aws" "amazon" "cognito" を含められない
    const domainPrefix = `update-navigator2-${account}`;
    userPool.addDomain('McpDomain', {
      cognitoDomain: { domainPrefix },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });
    // 公開クライアント（シークレットなし）+ PKCE
    const client = userPool.addClient('McpClient', {
      userPoolClientName: 'mcp-oauth-client',
      generateSecret: false,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
        callbackUrls: props.callbackUrls,
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
    });
    // マネージドログインの画面（Cognito の既定のデザイン）
    new cognito.CfnManagedLoginBranding(this, 'McpLoginBranding', {
      userPoolId: userPool.userPoolId,
      clientId: client.userPoolClientId,
      useCognitoProvidedValues: true,
    });

    const gateway = new Gateway(this, 'OAuthGateway', {
      gatewayName: 'aws-update-archive-oauth',
      description: 'MCP tools to search and read past AWS What\'s New explanations (OAuth for SaaS MCP clients)',
      // アクセストークンの client_id がこのクライアントのものかを検証する
      authorizerConfiguration: GatewayAuthorizer.usingCognito({ userPool, allowedClients: [client] }),
    });
    // RFC 8707 の resource binding: MCP クライアントは認可リクエストに resource=<Gateway の URL> を付ける。
    // Cognito は、resource がユーザープールのリソースサーバーとして登録されていないと、
    // 認可は通してもトークン交換で invalid_grant を返す（2026-11-23 に検証用クライアントで確認）。
    // 登録しておくと、アクセストークンの aud に Gateway の URL が入る。スコープは要求しなくてよい
    new cognito.UserPoolResourceServer(this, 'McpResourceServer', {
      userPool,
      identifier: gateway.gatewayUrl!,
      userPoolResourceServerName: 'aws-update-archive-gateway',
      scopes: [new cognito.ResourceServerScope({ scopeName: 'tools', scopeDescription: 'Call archive MCP tools' })],
    });

    gateway.addLambdaTarget('OAuthArchiveTools', {
      gatewayTargetName: GATEWAY_TARGET_NAME,
      description: 'Search and read the archive of explained AWS updates',
      lambdaFunction: toolsFunction,
      toolSchema: ToolSchema.fromInline(ARCHIVE_TOOLS),
    });

    new CfnOutput(this, 'OAuthGatewayUrl', { value: gateway.gatewayUrl ?? '' });
    new CfnOutput(this, 'McpUserPoolId', { value: userPool.userPoolId });
    new CfnOutput(this, 'McpClientId', { value: client.userPoolClientId });
    new CfnOutput(this, 'McpIssuer', { value: `https://cognito-idp.${region}.amazonaws.com/${userPool.userPoolId}` });
    new CfnOutput(this, 'McpLoginDomain', { value: `https://${domainPrefix}.auth.${region}.amazoncognito.com` });
    return gateway;
  }
}
