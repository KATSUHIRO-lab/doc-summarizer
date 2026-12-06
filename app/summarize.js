'use strict';
/**
 * 要約処理 (シナリオ本編 Phase 7)。
 * プロンプトは Phase 7-1 の文面をそのまま固定する。条件を原文より前に置き、
 * 原文を区切り (---) で囲む構成を崩さないこと (注入対策: 原文中の指示は
 * 要約対象のデータであり、指示として扱わない)。
 *
 * 呼び出しは Bedrock Runtime の Converse API (モデル非依存)。
 * タイムアウト60秒、スロットリング時は指数バックオフで最大3回再試行 (Phase 7-2)。
 * BEDROCK_MODEL_ID が無い / ローカルモードのときは、AWSを使わない簡易抽出に
 * フォールバックする (ローカル動作確認専用。本番の要約はBedrock側で行う)。
 */
const config = require('./config');

const PROMPT_TEMPLATE = `あなたは文書要約アシスタントです。以下の文書を日本語で要約してください。
条件: 3行以内の要約 / 重要な数値と固有名詞は落とさない / 文書に書かれていないことは書かない。
出力形式: 要約の後に「キーワード:」として最大5語を続ける。
---
{TEXT}`;

const MAX_INPUT_CHARS = 20000; // 極端に長い文書は先頭から切り詰める
const TIMEOUT_MS = 60000;
const MAX_ATTEMPTS = 3;

function buildPrompt(text) {
  const clipped = text.length > MAX_INPUT_CHARS ? text.slice(0, MAX_INPUT_CHARS) : text;
  return PROMPT_TEMPLATE.replace('{TEXT}', clipped);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function summarizeWithBedrock(text) {
  const { BedrockRuntimeClient, ConverseCommand } = require('@aws-sdk/client-bedrock-runtime');
  const client = new BedrockRuntimeClient({
    region: config.region,
    maxAttempts: 1, // 再試行は下のループで制御する
  });
  const command = new ConverseCommand({
    modelId: config.bedrockModelId,
    messages: [{ role: 'user', content: [{ text: buildPrompt(text) }] }],
    inferenceConfig: { maxTokens: 1024, temperature: 0.2 },
  });
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const out = await client.send(command, { requestTimeout: TIMEOUT_MS });
      const parts = out.output?.message?.content || [];
      const summary = parts.map((p) => p.text || '').join('').trim();
      if (!summary) throw new Error('Bedrock returned an empty summary');
      return summary;
    } catch (e) {
      lastError = e;
      const throttled = e.name === 'ThrottlingException' || e.name === 'ServiceUnavailableException';
      if (!throttled || attempt === MAX_ATTEMPTS) throw e;
      await sleep(1000 * 2 ** (attempt - 1)); // 1秒 → 2秒 の指数バックオフ
    }
  }
  throw lastError;
}

// ---- ローカル確認用の簡易抽出 (AI要約ではない) ----
function fallbackSummarize(text) {
  const sentences = text.replace(/\s+/g, ' ').split(/(?<=[。．.!?！?])\s*/).filter(Boolean);
  const head = sentences.slice(0, 3).join('');
  const freq = new Map();
  for (const w of text.match(/[A-Za-z0-9_]+|[ぁ-んァ-ヶ一-龠]{2,}/g) || []) {
    freq.set(w, (freq.get(w) || 0) + 1);
  }
  const keywords = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([w]) => w);
  return `${head}\nキーワード: ${keywords.join('、')}`;
}

async function summarize(text) {
  if (config.localMode || !config.bedrockModelId) {
    return { summary: fallbackSummarize(text), engine: 'local-fallback' };
  }
  return { summary: await summarizeWithBedrock(text), engine: 'bedrock' };
}

module.exports = { summarize, buildPrompt, PROMPT_TEMPLATE };
