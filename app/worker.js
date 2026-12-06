'use strict';
/**
 * doc-summarizer ワーカー (キュー駆動ワンショットタスク / シナリオ本編 Phase 6-1)
 * 常駐しない。起動したら SQS から1件受信し、処理して終了する。
 *
 *   SQSから1件受信 → 原文をS3 inputから取得 → Bedrockで要約 (Phase 7)
 *   → 要約をS3 outputへ {doc_id}.summary.txt として保存
 *   → DynamoDBを status=done + summary_s3_key で更新
 *   → メッセージを削除して終了コード0で終了
 *
 * 失敗したらメッセージを残したまま終了コード1で異常終了する。
 * 可視性タイムアウト (300秒) 経過後に再表示され、最大受信回数3を超えると
 * DLQ (s026191-lab-ai-jobs-dlq) へ移る ― Phase 2 / Phase 6 の設計どおり。
 * 起動は EventBridge Pipes (s026191-lab-ai-jobs-pipe) がSQSを起点に行う。
 */
const config = require('./config');
const store = require('./store');
const { summarize } = require('./summarize');

async function main() {
  const job = await store.receiveJob();
  if (!job) {
    console.log('no message in queue. exit 0');
    return 0;
  }
  const { docId } = job;
  console.log(`processing doc_id=${docId} (receiveCount=${job.receiveCount})`);
  const text = await store.getInput(docId);
  if (!text || !text.trim()) throw new Error(`empty document: ${docId}`);
  const { summary, engine } = await summarize(text);
  console.log(`summarized by ${engine}, ${summary.length} chars`);
  await store.putSummary(docId, summary);
  await store.updateResult(docId, {
    status: 'done',
    summary_s3_key: `${docId}.summary.txt`,
    updated_at: new Date().toISOString(),
  });
  await store.deleteJob(job.raw);
  console.log(`done doc_id=${docId}`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    // メッセージは削除しない → 再試行され、3回失敗でDLQへ (Phase 6-1)
    console.error('worker failed:', e);
    process.exit(1);
  });
