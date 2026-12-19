import { CfnOutput, Duration, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { ArchiveSearch } from './archive-search';
import { ExplainerHarness } from './explainer-harness';
import { createNodeFunction } from './node-function';
import { Pipeline, SLACK_SECRET_NAME } from './pipeline';
import { Storage } from './storage';

export interface NavigatorStackProps extends StackProps {
  modelId: string;
  scheduleEnabled: boolean;
  scheduleRateMinutes: number;
  /** OAuth 用 Gateway のクライアントの redirect_uri。空なら OAuth 用 Gateway を作らない */
  mcpOAuthCallbackUrls?: string[];
}

export class NavigatorStack extends Stack {
  constructor(scope: Construct, id: string, props: NavigatorStackProps) {
    super(scope, id, props);
    Tags.of(this).add('project', 'aws-update-navigator2');

    const storage = new Storage(this, 'Storage');
    const archive = new ArchiveSearch(this, 'Archive');

    // Phase 3: 過去の解説を MCP ツールとして提供する（AgentCore Gateway + Lambda）
    const toolsFn = createNodeFunction(this, 'ArchiveTools', 'archive-tools', {
      timeout: Duration.seconds(30),
      environment: {
        TABLE_NAME: storage.table.tableName,
        VECTOR_BUCKET_NAME: archive.vectorBucketName,
        VECTOR_INDEX_NAME: archive.indexName,
      },
    });
    storage.table.grantReadData(toolsFn);
    archive.grantSearch(toolsFn);
    const gateway = archive.addGateway(toolsFn);
    // SigV4 を使えない SaaS 型の MCP クライアント向け
    if (props.mcpOAuthCallbackUrls?.length) {
      archive.addOAuthGateway(toolsFn, { callbackUrls: props.mcpOAuthCallbackUrls });
    }

    const explainer = new ExplainerHarness(this, 'Explainer', { modelId: props.modelId, archiveGateway: gateway });
    const pipeline = new Pipeline(this, 'Pipeline', {
      storage,
      explainer,
      archive,
      scheduleEnabled: props.scheduleEnabled,
      scheduleRateMinutes: props.scheduleRateMinutes,
    });

    new CfnOutput(this, 'VectorBucketName', { value: archive.vectorBucketName });
    new CfnOutput(this, 'UpdatesTableName', { value: storage.table.tableName });
    new CfnOutput(this, 'ArchiveBucketName', { value: storage.bucket.bucketName });
    new CfnOutput(this, 'HarnessArn', { value: explainer.harnessArn });
    new CfnOutput(this, 'StateMachineArn', { value: pipeline.stateMachine.stateMachineArn });
    new CfnOutput(this, 'SlackSecretName', { value: SLACK_SECRET_NAME });
  }
}
