import { join } from 'node:path';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, type NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';

const PROJECT_ROOT = join(__dirname, '..', '..');
const FUNCTIONS_DIR = join(PROJECT_ROOT, 'functions');

/**
 * functions/<dir>/index.ts をバンドルする Lambda（Node.js 24 / arm64 / JSON ログ / ログ保持 1 か月）。
 * construct ID は `name` と `${name}Logs`（既存リソースを置き換えないよう、変更しないこと）。
 */
export function createNodeFunction(
  scope: Construct,
  name: string,
  dir: string,
  props: Partial<NodejsFunctionProps> = {},
): NodejsFunction {
  return new NodejsFunction(scope, name, {
    entry: join(FUNCTIONS_DIR, dir, 'index.ts'),
    projectRoot: PROJECT_ROOT,
    depsLockFilePath: join(PROJECT_ROOT, 'package-lock.json'),
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: lambda.Architecture.ARM_64,
    memorySize: 256,
    loggingFormat: lambda.LoggingFormat.JSON,
    logGroup: new logs.LogGroup(scope, `${name}Logs`, { retention: logs.RetentionDays.ONE_MONTH }),
    bundling: { minify: true, sourceMap: true, target: 'node24' },
    ...props,
    environment: { NODE_OPTIONS: '--enable-source-maps', ...props.environment },
  });
}
