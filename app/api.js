'use strict';
/**
 * doc-summarizer API (常駐サービス側 / シナリオ本編 Phase 5-1)
 * 重いAI処理はここでは行わない。登録・キュー投入・結果照会だけの薄いAPI。
 *
 *   GET  /health        200 { status, version, service } (ALBヘルスチェック用)
 *   POST /docs          本文テキスト (text/plain、または JSON {"text": "..."})
 *                       → doc_id採番 → 原文をS3 inputへ保存 → SQSへdoc_idを送信
 *                         → DynamoDBに status=queued を記録 → 202 { doc_id, status }
 *   GET  /docs/{doc_id} DynamoDBのステータスと、完了時は要約本文を返す
 *   GET  /              使い方の簡易案内 (JSON)
 *
 * 待ち受けポートは 8080 (環境変数 PORT で変更可)。認証情報は扱わない。
 */
const http = require('http');
const crypto = require('crypto');
const config = require('./config');
const store = require('./store');

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > config.maxBodyBytes) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function extractText(req, raw) {
  const type = req.headers['content-type'] || '';
  if (type.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw);
      return typeof parsed.text === 'string' ? parsed.text : '';
    } catch { return ''; }
  }
  return raw;
}

async function handlePostDocs(req, res) {
  const raw = await readBody(req);
  const text = extractText(req, raw).trim();
  if (!text) return sendJson(res, 400, { error: 'empty document text' });
  const docId = crypto.randomUUID();
  const now = new Date().toISOString();
  // Phase 5-1 の順序: 原文をS3 inputへ → SQSへdoc_idを送信 → DynamoDBに queued を記録
  await store.putInput(docId, text);
  await store.sendJob(docId);
  await store.putResult({ doc_id: docId, status: 'queued', updated_at: now });
  return sendJson(res, 202, { doc_id: docId, status: 'queued' });
}

async function handleGetDoc(res, docId) {
  const item = await store.getResult(docId);
  if (!item) return sendJson(res, 404, { error: 'document not found', doc_id: docId });
  const out = { doc_id: item.doc_id, status: item.status, updated_at: item.updated_at };
  if (item.summary_s3_key) out.summary_s3_key = item.summary_s3_key;
  if (item.status === 'done') {
    try { out.summary = await store.getSummary(docId); }
    catch (e) { console.error('summary fetch failed:', e.name || e.message); }
  }
  if (item.error) out.error = item.error;
  return sendJson(res, 200, out);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { status: 'ok', version: config.appVersion, service: 'doc-summarizer-api' });
    }
    if (req.method === 'GET' && url.pathname === '/') {
      return sendJson(res, 200, {
        service: 'doc-summarizer-api',
        endpoints: ['GET /health', 'POST /docs (本文テキスト)', 'GET /docs/{doc_id}'],
      });
    }
    if (req.method === 'POST' && url.pathname === '/docs') return await handlePostDocs(req, res);
    const m = url.pathname.match(/^\/docs\/([^/]+)$/);
    if (req.method === 'GET' && m) return await handleGetDoc(res, decodeURIComponent(m[1]));
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('request failed:', e);
    return sendJson(res, e.status || 500, { error: 'internal error' });
  }
});

server.listen(config.port, () => {
  console.log(`doc-summarizer api listening on :${config.port} (localMode=${config.localMode})`);
});
