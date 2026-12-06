#!/bin/sh
# ローカル動作確認 (AWSに接続しない LOCAL_MODE=1 の簡易確認)
# 使い方: sh scripts/local-test.sh
# APIを起動 → /health → 文書登録 → ワーカーを1回実行 → 結果照会、までを一気に流す。
set -e
cd "$(dirname "$0")/.."
export LOCAL_MODE=1
export LOCAL_DATA_DIR="${LOCAL_DATA_DIR:-./data}"
PORT="${PORT:-8080}"
BASE="http://127.0.0.1:${PORT}"

node app/api.js &
API_PID=$!
trap 'kill $API_PID 2>/dev/null || true' EXIT
sleep 1

echo "--- GET /health"
curl -s "${BASE}/health"; echo

echo "--- POST /docs"
DOC_ID=$(printf 'これは動作確認用のサンプル文書です。AWS実習シナリオ doc-summarizer の確認に使います。数値は 8080 番ポートと可視性タイムアウト 300 秒です。' \
  | curl -s -X POST "${BASE}/docs" -H 'Content-Type: text/plain; charset=utf-8' --data-binary @- \
  | sed -n 's/.*"doc_id":"\([^"]*\)".*/\1/p')
echo "doc_id=${DOC_ID}"

echo "--- worker (one-shot)"
node app/worker.js

echo "--- GET /docs/${DOC_ID}"
curl -s "${BASE}/docs/${DOC_ID}"; echo
echo "OK: status が done で summary が入っていれば一連の流れは動作しています (要約はローカル簡易抽出)。"
