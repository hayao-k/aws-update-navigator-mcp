import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Stack } from 'aws-cdk-lib';
import { CfnHarness, type Gateway } from 'aws-cdk-lib/aws-bedrockagentcore';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface ExplainerHarnessProps {
  /** Bedrock の推論プロファイル ID（例: global.anthropic.claude-sonnet-5-5） */
  modelId: string;
  harnessName?: string;
  /**
   * 過去の解説を検索する Gateway（Phase 3）。指定すると search_updates だけを許可し、
   * 関連する過去のアップデートを related_updates に入れさせる。
   */
  archiveGateway?: Gateway;
}

/** harness 上の Gateway ツール名。allowedTools のセレクタは "@<ツール名>/<ターゲット名>___<ツール名>" */
export const ARCHIVE_TOOL_NAME = 'archive';

export const AWS_KNOWLEDGE_MCP_URL = 'https://knowledge-mcp.global.api.aws';

/**
 * What's New 記事 1 件を解説する AgentCore harness。
 * ツールは AWS Knowledge MCP と（指定時）アーカイブの search_updates のみ許可し、
 * shell やファイル操作などの組み込みツールは使わせない。
 */
export class ExplainerHarness extends Construct {
  readonly harness: CfnHarness;
  readonly harnessArn: string;
  readonly modelId: string;

  constructor(scope: Construct, id: string, props: ExplainerHarnessProps) {
    super(scope, id);
    const { region, account } = Stack.of(this);
    const harnessName = props.harnessName ?? 'aws_update_explainer';
    this.modelId = props.modelId;
    // 推論プロファイル ID の地域プレフィックスを除いたものが基盤モデル ID
    const baseModelId = props.modelId.replace(/^(global|jp|apac|us|eu|au)\./, '');

    const role = new iam.Role(this, 'ExecutionRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': account },
          ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${region}:${account}:*` },
        },
      }),
      description: 'Execution role for the aws-update-navigator2 explainer harness',
    });

    const statements: iam.PolicyStatementProps[] = [
      {
        sid: 'BedrockModelInvocation',
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [
          `arn:aws:bedrock:${region}:${account}:inference-profile/${props.modelId}`,
          `arn:aws:bedrock:*::foundation-model/${baseModelId}*`,
        ],
      },
      { sid: 'EcrPublicTokenAccess', actions: ['ecr-public:GetAuthorizationToken'], resources: ['*'] },
      { sid: 'StsForEcrPublicPull', actions: ['sts:GetServiceBearerToken'], resources: ['*'] },
      {
        sid: 'XRayTracingAccess',
        actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'xray:GetSamplingRules', 'xray:GetSamplingTargets'],
        resources: ['*'],
      },
      {
        sid: 'CloudWatchLogsGroup',
        actions: ['logs:CreateLogGroup', 'logs:DescribeLogStreams'],
        resources: [`arn:aws:logs:${region}:${account}:log-group:/aws/bedrock-agentcore/runtimes/*`],
      },
      {
        sid: 'CloudWatchLogsDescribeGroups',
        actions: ['logs:DescribeLogGroups'],
        resources: [`arn:aws:logs:${region}:${account}:log-group:*`],
      },
      {
        sid: 'CloudWatchLogsStream',
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [`arn:aws:logs:${region}:${account}:log-group:/aws/bedrock-agentcore/runtimes/*:log-stream:*`],
      },
      { sid: 'CloudWatchLogsPutResourcePolicy', actions: ['logs:PutResourcePolicy'], resources: ['*'] },
      {
        sid: 'CloudWatchMetricsPublish',
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: { StringEquals: { 'cloudwatch:namespace': 'bedrock-agentcore' } },
      },
      {
        sid: 'AgentCoreWorkloadIdentity',
        actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetWorkloadAccessTokenForJWT'],
        resources: [
          `arn:aws:bedrock-agentcore:${region}:${account}:workload-identity-directory/default`,
          `arn:aws:bedrock-agentcore:${region}:${account}:workload-identity-directory/default/workload-identity/harness_${harnessName}-*`,
        ],
      },
    ];
    for (const s of statements) role.addToPolicy(new iam.PolicyStatement(s));

    const tools: CfnHarness.HarnessToolProperty[] = [
      { type: 'remote_mcp', name: 'aws_knowledge', config: { remoteMcp: { url: AWS_KNOWLEDGE_MCP_URL } } },
    ];
    const allowedTools = ['@aws_knowledge'];
    if (props.archiveGateway) {
      // Gateway は IAM 認証なので、harness の実行ロールで SigV4 署名して呼ぶ
      tools.push({
        type: 'agentcore_gateway',
        name: ARCHIVE_TOOL_NAME,
        config: { agentCoreGateway: { gatewayArn: props.archiveGateway.gatewayArn } },
      });
      // 読み取りの検索だけを許可する（get_update / list_recent は解説には不要）
      allowedTools.push(`@${ARCHIVE_TOOL_NAME}/archive___search_updates`);
      props.archiveGateway.grantInvoke(role);
    }

    this.harness = new CfnHarness(this, 'Resource', {
      harnessName,
      executionRoleArn: role.roleArn,
      model: { bedrockModelConfig: { modelId: props.modelId, maxTokens: 4096 } },
      systemPrompt: [{ text: readFileSync(join(__dirname, '..', 'prompts', 'explainer.md'), 'utf-8') }],
      tools,
      allowedTools,
      // 既定ではマネージド Memory が作られる。記事ごとに独立して解説するので、
      // 記事をまたいだ記憶は不要（別記事の内容が混ざる原因にもなる）ため無効にする
      memory: { disabled: {} },
      maxIterations: 8,
      maxTokens: 16_000,
      timeoutSeconds: 600,
    });
    // ロールのポリシーが付く前に harness が作られないようにする
    this.harness.node.addDependency(role);
    this.harnessArn = this.harness.attrArn;
  }
}
