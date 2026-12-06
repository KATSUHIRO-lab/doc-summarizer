'use strict';
/**
 * doc-summarizer の保管層。S3 / SQS / DynamoDB へのアクセスをここに集約する。
 *
 * AWSモード (通常): AWS SDK v3。認証はECSタスクロールに任せる (キー直書きなし)。
 *   - API用タスクロール:    SQS SendMessage / S3 PutObject(input) / DynamoDB Put,Update,Get
 *   - ワーカー用タスクロール: S3 Get(input),Put(output) / SQS Receive,Delete,ChangeVisibility
 *                            / DynamoDB Update,Get / Bedrock InvokeModel
 * ローカルモード (LOCAL_MODE=1): AWSに接続せず LOCAL_DATA_DIR 配下のファイルで代用する。
 *   data/input/<doc_id>.txt, data/output/<doc_id>.summary.txt,
 *   data/queue.json (SQS代用), data/results.json (DynamoDB代用)
 *   APIとワーカーを別プロセスで動かしても同じファイルを介して連携できる。
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');

// ---------------- ローカルモード ----------------
const local = {
  dir(sub) { const d = path.join(config.localDataDir, sub); fs.mkdirSync(d, { recursive: true }); return d; },
  readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } },
  writeJson(file, obj) { fs.writeFileSync(file, JSON.stringify(obj, null, 2)); },
  resultsFile() { return path.join(this.dir('.'), 'results.json'); },
  queueFile() { return path.join(this.dir('.'), 'queue.json'); },
};

const localStore = {
  async putInput(docId, text) {
    fs.writeFileSync(path.join(local.dir('input'), `${docId}.txt`), text, 'utf8');
  },
  async getInput(docId) {
    return fs.readFileSync(path.join(local.dir('input'), `${docId}.txt`), 'utf8');
  },
  async putSummary(docId, summary) {
    fs.writeFileSync(path.join(local.dir('output'), `${docId}.summary.txt`), summary, 'utf8');
  },
  async getSummary(docId) {
    return fs.readFileSync(path.join(local.dir('output'), `${docId}.summary.txt`), 'utf8');
  },
  async putResult(item) {
    const all = local.readJson(local.resultsFile(), {});
    all[item.doc_id] = item;
    local.writeJson(local.resultsFile(), all);
  },
  async updateResult(docId, attrs) {
    const all = local.readJson(local.resultsFile(), {});
    if (!all[docId]) throw new Error(`result not found: ${docId}`);
    all[docId] = { ...all[docId], ...attrs };
    local.writeJson(local.resultsFile(), all);
    return all[docId];
  },
  async getResult(docId) {
    const all = local.readJson(local.resultsFile(), {});
    return all[docId] || null;
  },
  async sendJob(docId) {
    const q = local.readJson(local.queueFile(), []);
    q.push({ doc_id: docId, receive_count: 0 });
    local.writeJson(local.queueFile(), q);
  },
  // 1件受信。receive_count を増やして返す (可視性タイムアウトの代用はしない簡易版)
  async receiveJob() {
    const q = local.readJson(local.queueFile(), []);
    const msg = q[0];
    if (!msg) return null;
    msg.receive_count += 1;
    local.writeJson(local.queueFile(), q);
    return { docId: msg.doc_id, receiveCount: msg.receive_count, raw: msg };
  },
  async deleteJob(raw) {
    const q = local.readJson(local.queueFile(), []);
    local.writeJson(local.queueFile(), q.filter((m) => m.doc_id !== raw.doc_id));
  },
};

// ---------------- AWSモード ----------------
let aws = null;
function awsClients() {
  if (aws) return aws;
  const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
  const {
    SQSClient, GetQueueUrlCommand, SendMessageCommand,
    ReceiveMessageCommand, DeleteMessageCommand,
  } = require('@aws-sdk/client-sqs');
  const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, PutCommand, GetCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
  const region = config.region;
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  aws = {
    s3: new S3Client({ region }),
    sqs: new SQSClient({ region }),
    ddb,
    PutObjectCommand, GetObjectCommand,
    GetQueueUrlCommand, SendMessageCommand, ReceiveMessageCommand, DeleteMessageCommand,
    PutCommand, GetCommand, UpdateCommand,
    queueUrlCache: null,
  };
  return aws;
}

async function resolveQueueUrl() {
  if (config.queueUrl) return config.queueUrl;
  const c = awsClients();
  if (c.queueUrlCache) return c.queueUrlCache;
  const out = await c.sqs.send(new c.GetQueueUrlCommand({ QueueName: config.queueName }));
  c.queueUrlCache = out.QueueUrl;
  return c.queueUrlCache;
}

async function streamToString(body) {
  if (typeof body.transformToString === 'function') return body.transformToString('utf-8');
  const chunks = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf-8');
}

const awsStore = {
  async putInput(docId, text) {
    const c = awsClients();
    await c.s3.send(new c.PutObjectCommand({
      Bucket: config.inputBucket, Key: `${docId}.txt`,
      Body: text, ContentType: 'text/plain; charset=utf-8',
    }));
  },
  async getInput(docId) {
    const c = awsClients();
    const out = await c.s3.send(new c.GetObjectCommand({
      Bucket: config.inputBucket, Key: `${docId}.txt`,
    }));
    return streamToString(out.Body);
  },
  async putSummary(docId, summary) {
    const c = awsClients();
    await c.s3.send(new c.PutObjectCommand({
      Bucket: config.outputBucket, Key: `${docId}.summary.txt`,
      Body: summary, ContentType: 'text/plain; charset=utf-8',
    }));
  },
  async getSummary(docId) {
    const c = awsClients();
    const out = await c.s3.send(new c.GetObjectCommand({
      Bucket: config.outputBucket, Key: `${docId}.summary.txt`,
    }));
    return streamToString(out.Body);
  },
  async putResult(item) {
    const c = awsClients();
    await c.ddb.send(new c.PutCommand({ TableName: config.resultsTable, Item: item }));
  },
  async updateResult(docId, attrs) {
    const c = awsClients();
    const names = {}; const values = {}; const sets = [];
    Object.entries(attrs).forEach(([k, v], i) => {
      names[`#k${i}`] = k; values[`:v${i}`] = v; sets.push(`#k${i} = :v${i}`);
    });
    const out = await c.ddb.send(new c.UpdateCommand({
      TableName: config.resultsTable, Key: { doc_id: docId },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: names, ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    }));
    return out.Attributes;
  },
  async getResult(docId) {
    const c = awsClients();
    const out = await c.ddb.send(new c.GetCommand({
      TableName: config.resultsTable, Key: { doc_id: docId },
    }));
    return out.Item || null;
  },
  async sendJob(docId) {
    const c = awsClients();
    const QueueUrl = await resolveQueueUrl();
    await c.sqs.send(new c.SendMessageCommand({
      QueueUrl, MessageBody: JSON.stringify({ doc_id: docId }),
    }));
  },
  // ワンショット用: 最大10秒待って1件受信。なければ null。
  async receiveJob() {
    const c = awsClients();
    const QueueUrl = await resolveQueueUrl();
    const out = await c.sqs.send(new c.ReceiveMessageCommand({
      QueueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 10,
      AttributeNames: ['ApproximateReceiveCount'],
    }));
    const msg = (out.Messages || [])[0];
    if (!msg) return null;
    let docId = msg.Body;
    try { docId = JSON.parse(msg.Body).doc_id || msg.Body; } catch { /* doc_idそのものが本文の場合 */ }
    return {
      docId,
      receiveCount: Number(msg.Attributes?.ApproximateReceiveCount || 1),
      raw: msg,
    };
  },
  async deleteJob(raw) {
    const c = awsClients();
    const QueueUrl = await resolveQueueUrl();
    await c.sqs.send(new c.DeleteMessageCommand({ QueueUrl, ReceiptHandle: raw.ReceiptHandle }));
  },
};

module.exports = config.localMode ? localStore : awsStore;
