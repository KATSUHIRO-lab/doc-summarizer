'use strict';
/**
 * doc-summarizer 共通設定。
 * 値はすべて環境変数から読む (シナリオ本編 Phase 5-3 / Phase 6-1)。
 * 認証情報はコードに書かない。ECS上ではタスクロールが自動で使われる。
 *
 * 本編タスク定義の環境変数 (API / ワーカー共通の5行):
 *   AWS_REGION       = ap-northeast-1
 *   INPUT_BUCKET     = s026191-lab-ai-input-<アカウントID>
 *   OUTPUT_BUCKET    = s026191-lab-ai-output-<アカウントID>
 *   JOBS_QUEUE_NAME  = s026191-lab-ai-jobs
 *   RESULTS_TABLE    = s026191-lab-ai-results
 * ワーカーだけ追加:
 *   BEDROCK_MODEL_ID = Phase 0 でメモしたモデルID (環境依存のため固定しない)
 *
 * ローカル動作確認用:
 *   LOCAL_MODE=1     S3/SQS/DynamoDB/Bedrock を使わず ./data 配下のファイルで代用
 *   LOCAL_DATA_DIR   代用データの置き場 (既定: ./data)
 *   PORT             APIの待ち受けポート (既定: 8080)
 *   APP_VERSION      /health で返す版数 (CI/CD編で変更して確認する値)
 */
module.exports = {
  port: Number(process.env.PORT || 8080),
  region: process.env.AWS_REGION || 'ap-northeast-1',
  inputBucket: process.env.INPUT_BUCKET || '',
  outputBucket: process.env.OUTPUT_BUCKET || '',
  queueName: process.env.JOBS_QUEUE_NAME || 's026191-lab-ai-jobs',
  queueUrl: process.env.JOBS_QUEUE_URL || '', // 直接指定があれば名前解決より優先
  resultsTable: process.env.RESULTS_TABLE || 's026191-lab-ai-results',
  bedrockModelId: process.env.BEDROCK_MODEL_ID || '',
  appVersion: process.env.APP_VERSION || '1.0.0',
  localMode: process.env.LOCAL_MODE === '1',
  localDataDir: process.env.LOCAL_DATA_DIR || './data',
  maxBodyBytes: 1024 * 1024, // POST /docs の上限 1MB
};
