import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { NavigatorStack } from '../infra/lib/navigator-stack';

let template: Template;

beforeAll(() => {
  const app = new App();
  const stack = new NavigatorStack(app, 'Test', {
    env: { account: '123456789012', region: 'ap-northeast-1' },
    modelId: 'global.anthropic.claude-sonnet-5-5',
    scheduleEnabled: true,
    scheduleRateMinutes: 30,
    mcpOAuthCallbackUrls: ['https://app.example.com/api/oauth2/callback'],
  });
  template = Template.fromStack(stack);
});

describe('NavigatorStack', () => {
  it('harness は AWS Knowledge MCP とアーカイブの search_updates だけを許可し、プロンプトを読み込む', () => {
    template.hasResourceProperties('AWS::BedrockAgentCore::Harness', {
      HarnessName: 'aws_update_explainer',
      Model: { BedrockModelConfig: { ModelId: 'global.anthropic.claude-sonnet-5-5' } },
      AllowedTools: ['@aws_knowledge', '@archive/archive___search_updates'],
      Memory: { Disabled: {} },
      Tools: [
        { Type: 'remote_mcp', Name: 'aws_knowledge', Config: { RemoteMcp: { Url: 'https://knowledge-mcp.global.api.aws' } } },
        { Type: 'agentcore_gateway', Name: 'archive', Config: { AgentCoreGateway: { GatewayArn: Match.anyValue() } } },
      ],
      SystemPrompt: [{ Text: Match.stringLikeRegexp('AWS What\'s New') }],
    });
    // Gateway は IAM 認証なので、harness の実行ロールに InvokeGateway が必要
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([Match.objectLike({ Action: 'bedrock-agentcore:InvokeGateway' })]),
      },
    });
  });

  it('テンプレートは ASCII のみ（CloudFormation は日本語を文字化けさせるため）', () => {
    const json = JSON.stringify(template.toJSON());
    const nonAscii = json.match(/[^\x00-\x7f]+/g);
    expect(nonAscii).toBeNull();
  });

  it('harness の実行ロールは推論プロファイルだけを呼べる', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'BedrockModelInvocation',
            Resource: [
              'arn:aws:bedrock:ap-northeast-1:123456789012:inference-profile/global.anthropic.claude-sonnet-5-5',
              'arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-5-5*',
            ],
          }),
        ]),
      },
    });
  });

  it('ステートマシンが InvokeHarness を JSONata で呼び、harness の呼び出し権限を持つ', () => {
    const sm = template.findResources('AWS::StepFunctions::StateMachine');
    const def = JSON.stringify(Object.values(sm)[0].Properties.DefinitionString);
    expect(def).toContain('arn:aws:states:::bedrockagentcore:invokeHarness');
    expect(def).toContain('JSONata');
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'InvokeExplainerHarness',
            Action: ['bedrock-agentcore:InvokeHarness', 'bedrock-agentcore:InvokeAgentRuntime'],
          }),
        ]),
      },
    });
  });

  it('Slack 設定用の Secret は空の値で作られ、ステートマシンの最後に PostPending がある', () => {
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'aws-update-navigator2/slack',
      SecretString: JSON.stringify({ botToken: '', channelId: '' }),
    });
    const sm = template.findResources('AWS::StepFunctions::StateMachine');
    const def = JSON.stringify(Object.values(sm)[0].Properties.DefinitionString);
    expect(def).toContain('PostPending');
    expect(def).not.toContain('NothingNew');
  });

  it('30 分ごとの通常実行（7 日）と、毎日の拾い直し（30 日）でステートマシンを起動する', () => {
    template.resourceCountIs('AWS::Scheduler::Schedule', 2);
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'rate(30 minutes)',
      State: 'ENABLED',
      Target: Match.objectLike({ Input: JSON.stringify({ lookbackHours: 168 }) }),
    });
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'cron(15 4 * * ? *)',
      ScheduleExpressionTimezone: 'Asia/Tokyo',
      State: 'ENABLED',
      Target: Match.objectLike({ Input: JSON.stringify({ lookbackHours: 720 }) }),
    });
  });

  it('検索インデックスは日本語と英語の全文検索を有効にし、Gateway は IAM 認証で 3 つのツールを公開する', () => {
    template.hasResourceProperties('AWS::S3Vectors::Index', {
      IndexName: 'updates',
      Dimension: 1024,
      DistanceMetric: 'cosine',
      MetadataConfiguration: {
        NonFilterableMetadataKeys: ['text_ja', 'text_en', 'title', 'title_ja', 'summary', 'url'],
        TextSearchConfigurations: [
          { MetadataKey: 'text_ja', Language: 'ja' },
          { MetadataKey: 'text_en', Language: 'en' },
        ],
      },
    });
    template.hasResourceProperties('AWS::BedrockAgentCore::Gateway', { AuthorizerType: 'AWS_IAM', ProtocolType: 'MCP' });
    const targets = template.findResources('AWS::BedrockAgentCore::GatewayTarget');
    const json = JSON.stringify(Object.values(targets)[0].Properties);
    for (const tool of ['search_updates', 'get_update', 'list_recent']) expect(json).toContain(tool);
  });

  it('OAuth 用の Gateway は Cognito の JWT で認証し、公開クライアント + authorization code を使う', () => {
    template.resourceCountIs('AWS::BedrockAgentCore::Gateway', 2);
    template.hasResourceProperties('AWS::BedrockAgentCore::Gateway', {
      Name: 'aws-update-archive-oauth',
      AuthorizerType: 'CUSTOM_JWT',
      AuthorizerConfiguration: {
        CustomJWTAuthorizer: Match.objectLike({ DiscoveryUrl: Match.anyValue(), AllowedClients: Match.anyValue() }),
      },
    });
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: false,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      CallbackURLs: ['https://app.example.com/api/oauth2/callback'],
      SupportedIdentityProviders: ['COGNITO'],
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolDomain', { ManagedLoginVersion: 2 });
    template.resourceCountIs('AWS::Cognito::ManagedLoginBranding', 1);
    // resource binding のため、Gateway の URL を識別子にしたリソースサーバーを登録する
    template.hasResourceProperties('AWS::Cognito::UserPoolResourceServer', {
      Identifier: { 'Fn::GetAtt': [Match.stringLikeRegexp('ArchiveOAuthGateway'), 'GatewayUrl'] },
    });
  });

  it('アーカイブ（DynamoDB / S3）はスタック削除時も保持する', () => {
    template.hasResource('AWS::DynamoDB::Table', { DeletionPolicy: 'Retain' });
    template.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      GlobalSecondaryIndexes: [Match.objectLike({ IndexName: 'byStatus' })],
    });
  });
});
