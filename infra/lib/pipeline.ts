import { Duration, SecretValue, TimeZone } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Schedule, ScheduleExpression, ScheduleTargetInput } from 'aws-cdk-lib/aws-scheduler';
import { StepFunctionsStartExecution } from 'aws-cdk-lib/aws-scheduler-targets';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import type { ArchiveSearch } from './archive-search';
import type { ExplainerHarness } from './explainer-harness';
import { createNodeFunction } from './node-function';
import type { Storage } from './storage';

export interface PipelineProps {
  storage: Storage;
  explainer: ExplainerHarness;
  /** 解説を検索インデックスに書き込む（Phase 3） */
  archive: ArchiveSearch;
  scheduleEnabled: boolean;
  scheduleRateMinutes: number;
  /**
   * 通常実行の取得範囲（時間）。掲載日時が実際の公開より遅れる記事があるため、間隔より広く取る。
   * 2026-11 の実測（1000 件）で、ずれが 48h を超えたのは約 2%、7 日を超えたのは約 0.7%。
   * 48h だと 2 日以上遅れて現れた記事が拾い直し（最大約 1 日後）まで待つため、7 日にした（2026-11-23）。
   * 範囲を広げても、登録済みかは BatchGetItem で確かめるだけなので、費用はほぼ増えない。
   */
  lookbackHours?: number;
  /** 1 日 1 回の拾い直しの取得範囲（時間）。実測の最大のずれは約 26 日だった。 */
  sweepLookbackHours?: number;
  /** 1 回の実行で解説する最大件数 */
  maxItemsPerRun?: number;
  /** 同時に解説する件数（Map の MaxConcurrency） */
  maxConcurrency?: number;
}

export const SLACK_SECRET_NAME = 'aws-update-navigator2/slack';

/** 通常実行（30 分ごと）の取得範囲（時間）= 7 日 */
export const DEFAULT_LOOKBACK_HOURS = 24 * 7;

/**
 * EventBridge Scheduler → Step Functions で、取得・重複排除・解説・保存・Slack 投稿を行う。
 */
export class Pipeline extends Construct {
  readonly stateMachine: sfn.StateMachine;
  readonly slackSecret: secretsmanager.Secret;
  readonly schedule: Schedule;
  readonly sweepSchedule: Schedule;

  constructor(scope: Construct, id: string, props: PipelineProps) {
    super(scope, id);
    const { table, bucket } = props.storage;
    const harnessArn = props.explainer.harnessArn;

    const fn = (name: string, dir: string, extra: Partial<NodejsFunctionProps>) =>
      createNodeFunction(this, name, dir, {
        ...extra,
        environment: { TABLE_NAME: table.tableName, ...extra.environment },
      });

    const collectFn = fn('CollectUpdates', 'collect-updates', {
      timeout: Duration.minutes(3),
      environment: {
        // 実行入力に lookbackHours がないとき（手動実行など）の既定値
        DEFAULT_LOOKBACK_HOURS: String(props.lookbackHours ?? DEFAULT_LOOKBACK_HOURS),
        MAX_ITEMS_PER_RUN: String(props.maxItemsPerRun ?? 20),
        MAX_ATTEMPTS: '3',
        LEASE_MINUTES: '60',
      },
    });
    table.grantReadWriteData(collectFn);

    const persistFn = fn('PersistExplanation', 'persist-explanation', {
      timeout: Duration.seconds(60),
      environment: {
        BUCKET_NAME: bucket.bucketName,
        MODEL_ID: props.explainer.modelId,
        HARNESS_ARN: harnessArn,
        VECTOR_BUCKET_NAME: props.archive.vectorBucketName,
        VECTOR_INDEX_NAME: props.archive.indexName,
      },
    });
    table.grantWriteData(persistFn);
    bucket.grantPut(persistFn, 'explanations/*');
    props.archive.grantWrite(persistFn);

    // Slack の Bot Token と投稿先チャンネル。値は空で作成し、デプロイ後に put-secret-value で設定する。
    // 値が空のあいだ、投稿 Lambda は投稿を飛ばす（解説は続ける）。
    // テンプレートの SecretString は変わらないので、再デプロイしても設定した値は上書きされない。
    this.slackSecret = new secretsmanager.Secret(this, 'SlackConfig', {
      secretName: SLACK_SECRET_NAME,
      description: 'Slack settings for aws-update-navigator2. JSON: {"botToken":"xoxb-...","channelId":"C..."}',
      secretObjectValue: {
        botToken: SecretValue.unsafePlainText(''),
        channelId: SecretValue.unsafePlainText(''),
      },
    });

    const postFn = fn('PostToSlack', 'post-to-slack', {
      timeout: Duration.minutes(10),
      environment: {
        SLACK_SECRET_ARN: this.slackSecret.secretArn,
        MAX_POST_ATTEMPTS: '5',
        POST_LEASE_MINUTES: '15',
        MAX_POSTS_PER_RUN: '40',
        POST_INTERVAL_MS: '1100',
      },
    });
    table.grantReadWriteData(postFn);
    this.slackSecret.grantRead(postFn);

    // ---- 1 記事あたりの処理（Map の中） ----
    const load = tasks.DynamoGetItem.jsonata(this, 'LoadUpdate', {
      table,
      key: { id: tasks.DynamoAttributeValue.fromString('{% $states.input %}') },
      consistentRead: true,
      assign: { item: '{% $states.result.Item %}' },
    });

    const markFailed = tasks.DynamoUpdateItem.jsonata(this, 'MarkFailed', {
      table,
      key: { id: tasks.DynamoAttributeValue.fromString('{% $item.id.S %}') },
      updateExpression: 'SET #s = :failed, lastError = :err, updatedAt = :now REMOVE leaseUntil',
      expressionAttributeNames: { '#s': 'status' },
      expressionAttributeValues: {
        ':failed': tasks.DynamoAttributeValue.fromString('FAILED'),
        ':err': tasks.DynamoAttributeValue.fromString(
          '{% $substring($string($states.input.Error) & ": " & $string($states.input.Cause), 0, 1000) %}',
        ),
        ':now': tasks.DynamoAttributeValue.fromString('{% $now() %}'),
      },
      outputs: { id: '{% $item.id.S %}', status: 'FAILED' },
    });

    const prompt =
      '{% "<article>\\n<title>" & $item.title.S & "</title>\\n<url>" & $item.url.S & "</url>\\n<posted_at>" & ' +
      '$item.postedAt.S & "</posted_at>\\n<body>\\n" & $item.bodyText.S & "\\n</body>\\n</article>\\n\\n" & ' +
      '"Explain the article above in Japanese and output only the specified JSON object." %}';
    // 注意: CloudFormation はテンプレート中の日本語を文字化けさせるため、テンプレートに入る文字列は ASCII のみにする

    // CDK に InvokeHarness の L2 タスクがないため CustomState で記述する
    const explain = new sfn.CustomState(this, 'Explain', {
      stateJson: {
        Type: 'Task',
        QueryLanguage: 'JSONata',
        Resource: 'arn:aws:states:::bedrockagentcore:invokeHarness',
        Arguments: {
          HarnessArn: harnessArn,
          RuntimeSessionId: '{% $uuid() %}',
          Messages: [{ Role: 'user', Content: [{ Text: prompt }] }],
        },
        TimeoutSeconds: 900,
      },
    });
    explain.addRetry({
      errors: ['States.TaskFailed', 'States.Timeout'],
      maxAttempts: 2,
      interval: Duration.seconds(20),
      backoffRate: 2,
    });
    explain.addCatch(markFailed, { errors: ['States.ALL'] });

    const persist = tasks.LambdaInvoke.jsonata(this, 'Persist', {
      lambdaFunction: persistFn,
      payload: sfn.TaskInput.fromObject({
        id: '{% $item.id.S %}',
        url: '{% $item.url.S %}',
        title: '{% $item.title.S %}',
        postedAt: '{% $item.postedAt.S %}',
        bodyText: '{% $item.bodyText.S %}',
        harness: '{% $states.input %}',
      }),
      outputs: '{% $states.result.Payload %}',
    });
    // 検索インデックスへの書き込み失敗は一時的なことが多いので再試行する（解説はやり直さない）
    persist.addRetry({ errors: ['IndexingError'], maxAttempts: 3, interval: Duration.seconds(10), backoffRate: 2 });
    persist.addCatch(markFailed, { errors: ['States.ALL'] });

    // ---- 全体 ----
    const collect = tasks.LambdaInvoke.jsonata(this, 'Collect', {
      lambdaFunction: collectFn,
      outputs: '{% $states.result.Payload %}',
    });

    const explainEach = sfn.Map.jsonata(this, 'ExplainEach', {
      items: sfn.ProvideItems.jsonata('{% $states.input.ids %}'),
      maxConcurrency: props.maxConcurrency ?? 3,
      assign: { explained: '{% $states.result %}' },
    });
    explainEach.itemProcessor(load.next(explain).next(persist));

    // 投稿は解説と切り離し、毎回の実行の最後に EXPLAINED を古い順に投稿する。
    // 投稿に失敗した記事は EXPLAINED のまま残り、次の実行で再試行される（解説はやり直さない）。
    const postPending = tasks.LambdaInvoke.jsonata(this, 'PostPending', {
      lambdaFunction: postFn,
      payload: sfn.TaskInput.fromObject({}),
      outputs: '{% { "explained": $explained, "slack": $states.result.Payload } %}',
    });
    explainEach.next(postPending);

    const definition = collect.next(
      sfn.Choice.jsonata(this, 'AnythingToExplain?')
        .when(sfn.Condition.jsonata('{% $count($states.input.ids) > 0 %}'), explainEach)
        .otherwise(postPending),
    );

    this.stateMachine = new sfn.StateMachine(this, 'StateMachine', {
      queryLanguage: sfn.QueryLanguage.JSONATA,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      timeout: Duration.hours(1),
      logs: {
        destination: new logs.LogGroup(this, 'StateMachineLogs', { retention: logs.RetentionDays.ONE_MONTH }),
        level: sfn.LogLevel.ERROR,
        includeExecutionData: true,
      },
    });
    this.stateMachine.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'InvokeExplainerHarness',
        actions: ['bedrock-agentcore:InvokeHarness', 'bedrock-agentcore:InvokeAgentRuntime'],
        resources: [
          harnessArn,
          `${harnessArn}/*`,
          props.explainer.harness.attrEnvironmentAgentCoreRuntimeEnvironmentAgentRuntimeArn,
        ],
      }),
    );

    // 2 本のスケジュールは同じステートマシンを使う。重なっても条件付き書き込みとリースで二重処理しない
    this.schedule = new Schedule(this, 'Schedule', {
      description: 'Poll AWS What\'s New and explain new updates',
      schedule: ScheduleExpression.rate(Duration.minutes(props.scheduleRateMinutes)),
      target: new StepFunctionsStartExecution(this.stateMachine, {
        input: ScheduleTargetInput.fromObject({ lookbackHours: props.lookbackHours ?? DEFAULT_LOOKBACK_HOURS }),
      }),
      enabled: props.scheduleEnabled,
    });

    this.sweepSchedule = new Schedule(this, 'SweepSchedule', {
      description: 'Daily sweep for late-appearing What\'s New updates (backdated postDateTime)',
      schedule: ScheduleExpression.cron({ minute: '15', hour: '4', timeZone: TimeZone.ASIA_TOKYO }),
      target: new StepFunctionsStartExecution(this.stateMachine, {
        input: ScheduleTargetInput.fromObject({ lookbackHours: props.sweepLookbackHours ?? 24 * 30 }),
      }),
      enabled: props.scheduleEnabled,
    });
  }
}
