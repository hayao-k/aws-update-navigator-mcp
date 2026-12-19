#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { NavigatorStack } from '../lib/navigator-stack';

/**
 * context の値を URL の配列にする。
 * cdk.context.json では配列、`-c` では文字列（JSON の配列またはカンマ区切り）で渡される。
 */
function toUrlList(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map(String);
  const text = String(value).trim();
  if (text.startsWith('[')) return (JSON.parse(text) as unknown[]).map(String);
  return text.split(',').map((s) => s.trim()).filter(Boolean);
}

const app = new App();

new NavigatorStack(app, 'AwsUpdateNavigator2', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-northeast-1' },
  modelId: app.node.tryGetContext('modelId'),
  scheduleEnabled: String(app.node.tryGetContext('scheduleEnabled')) !== 'false',
  scheduleRateMinutes: Number(app.node.tryGetContext('scheduleRateMinutes') ?? 30),
  // 環境ごとの値なので cdk.json には書かない。cdk.context.json（Git の管理外）か -c で渡す
  mcpOAuthCallbackUrls: toUrlList(app.node.tryGetContext('mcpOAuthCallbackUrls')),
});
