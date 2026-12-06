# doc-summarizer アプリコード

AWS実習シナリオ本編「ECS × AI ― AI文書要約パイプライン doc-summarizer」のアプリ本体です。
シナリオ資料では仕様だけが示され「自作する最小実装」になっていた部分を、本編 Phase 5-1 / Phase 6-1 / Phase 7 の仕様どおりに実装しました。

## 構成

```
利用者 → ALB (HTTP 80) → ECSサービス: API (常駐, ポート8080)
                            │ 原文を保存        │ 仕事を投入      │ 状態を記録
                            ▼                   ▼                 ▼
                         S3 input           SQS jobs        DynamoDB results
                                                │ EventBridge Pipes が起動
                                                ▼
                         ECSタスク: ワーカー (ワンショット)
                            原文取得 → Bedrockで要約 → S3 output へ保存 → 状態を done に更新
```

| 役割 | 実体 | シナリオ対応 |
|---|---|---|
| API | ECSサービス `s026191-lab-ai-api`（Fargate常駐） | 本編 Phase 5 |
| ワーカー | ECSタスク `s026191-lab-ai-worker`（都度起動して終了） | 本編 Phase 6 |
| 要約 | Amazon Bedrock（Converse API、モデルは環境変数で指定） | 本編 Phase 7 |

## ファイル

```
doc-summarizer/
├── Dockerfile                          # API用 (ポート8080, /health ヘルスチェック付き)
├── Dockerfile.worker                   # ワーカー用 (違いは CMD だけ)
├── buildspec.yml                       # API用 CodeBuild / CI/CD編 Phase 4 の全文
├── buildspec-worker.yml                # ワーカー用 CodeBuild (2つ目のプロジェクトで指定)
├── package.json
├── .env.example                        # ローカル確認用の環境変数の見本
├── ecs-task-definition-api.example.json    # 参考用 (本編はGUI入力が前提)
├── ecs-task-definition-worker.example.json # 参考用 (同上)
├── scripts/
│   └── local-test.sh                   # AWSなしで一連の流れを確認するスクリプト
└── app/
    ├── api.js                          # API本体 (下記エンドポイント)
    ├── worker.js                       # ワーカー本体 (SQSから1件処理して終了)
    ├── summarize.js                    # Bedrock呼び出し + プロンプト (Phase 7 の文面)
    ├── store.js                        # S3 / SQS / DynamoDB アクセス集約
    └── config.js                       # 環境変数の読み込み
```

## APIの仕様 (Phase 5-1)

| エンドポイント | 動作 |
|---|---|
| `GET /health` | 200 で `{status, version, service}` を返す (ALBヘルスチェック用) |
| `POST /docs` | 本文テキストを受け付け、doc_id採番 → 原文をS3 inputへ保存 → SQSへdoc_idを送信 → DynamoDBに `status=queued` を記録し、202で doc_id を返す |
| `GET /docs/{doc_id}` | DynamoDBのステータスと、完了時は要約本文を返す |

- `POST /docs` の本文は `text/plain` の生テキスト、または JSON `{"text": "..."}` のどちらでも可。本文上限は1MB、空文書は400。
- DynamoDBの項目は `doc_id / status (queued・done・failed) / summary_s3_key / updated_at` (Phase 2-3 の形)。
- 要約ファイルはS3 outputへ `{doc_id}.summary.txt` として保存 (Phase 7-2)。

## 環境変数 (Phase 5-3 / Phase 6-1)

ECSではタスク定義の環境変数で渡します。認証情報はコードにも .env にも書きません (タスクロールに任せる)。

| キー | API | ワーカー | 値 |
|---|---|---|---|
| `AWS_REGION` | ✓ | ✓ | `ap-northeast-1` |
| `INPUT_BUCKET` | ✓ | ✓ | `s026191-lab-ai-input-<アカウントID>` |
| `OUTPUT_BUCKET` | ✓ | ✓ | `s026191-lab-ai-output-<アカウントID>` |
| `JOBS_QUEUE_NAME` | ✓ | ✓ | `s026191-lab-ai-jobs` (URLで渡したい場合は `JOBS_QUEUE_URL` も可) |
| `RESULTS_TABLE` | ✓ | ✓ | `s026191-lab-ai-results` |
| `BEDROCK_MODEL_ID` | ― | ✓ | Phase 0 でメモしたモデルID (環境依存のため本書・本コードでは固定しない) |
| `PORT` | ✓ | ― | 既定 `8080` |
| `APP_VERSION` | ✓ | ― | `/health` で返す版数。CI/CD編で変更してデプロイ確認に使う |

権限はシナリオ Phase 3 の分離どおりです。APIタスクロールにBedrock権限は無く、Bedrockを呼べるのはワーカータスクロールだけです (InvokeModel も Phase 0 のモデル1つだけに限定)。

## ワーカーの動き (Phase 6-1 / Phase 7)

1. SQS `s026191-lab-ai-jobs` から1件受信 (最大10秒待ち、無ければ終了コード0で終了)
2. 原文をS3 inputから取得し、Phase 7 のプロンプト (条件を原文より前に固定し、原文を `---` で囲む) でBedrockを呼ぶ。タイムアウト60秒、スロットリング時は指数バックオフで最大3回再試行
3. 要約をS3 outputへ `{doc_id}.summary.txt` として保存し、DynamoDBを `status=done` + `summary_s3_key` で更新
4. メッセージを削除して終了コード0で終了

失敗した場合はメッセージを削除せず終了コード1で異常終了します。可視性タイムアウト300秒の経過後に再表示され、最大受信回数3を超えるとDLQ `s026191-lab-ai-jobs-dlq` へ移ります。

## ローカルで動作確認する (AWS不要)

Node.js 20以上があれば、AWSに接続せずに一連の流れを確認できます。
`LOCAL_MODE=1` のときは S3/SQS/DynamoDB の代わりに `./data` 配下のファイルを使い、要約は Bedrock の代わりに簡易抽出 (先頭3文＋頻出語キーワード) になります。**ローカルの要約文はAI要約ではありません**。流れと画面の確認用です。

```sh
sh scripts/local-test.sh
```

手動で試す場合:

```sh
export LOCAL_MODE=1
node app/api.js &                 # http://localhost:8080
curl http://localhost:8080/health
curl -X POST http://localhost:8080/docs -H 'Content-Type: text/plain' --data-binary @sample.txt
node app/worker.js                # 1件処理して終了
curl http://localhost:8080/docs/<doc_id>
```

Dockerでの確認 (APIのみ):

```sh
docker build -t doc-summarizer-api .
docker run -p 8080:8080 -e LOCAL_MODE=1 doc-summarizer-api
```

## AWSへ載せる手順 (シナリオ本編との対応)

1. **Phase 4**: ECRリポジトリ `s026191-lab-ai-api` / `s026191-lab-ai-worker` にそれぞれ push する。

```sh
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
REGION=ap-northeast-1
aws ecr get-login-password --region $REGION | docker login --username AWS --password-stdin $ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com

docker build -t $ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com/s026191-lab-ai-api:latest .
docker push $ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com/s026191-lab-ai-api:latest

docker build -f Dockerfile.worker -t $ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com/s026191-lab-ai-worker:latest .
docker push $ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com/s026191-lab-ai-worker:latest
```

2. **Phase 5**: APIのタスク定義 (ファミリー `s026191-lab-ai-api`、0.25 vCPU / 0.5 GB、コンテナ名 `api`、ポート8080、ログ `/ecs/s026191-lab-ai-api`、環境変数は上の表の5行) を作り、サービス + ALB で公開する。
3. **Phase 6**: ワーカーのタスク定義 (ファミリー `s026191-lab-ai-worker`、0.5 vCPU / 1 GB、ポートなし、ログ `/ecs/s026191-lab-ai-worker`、環境変数は5行 + `BEDROCK_MODEL_ID`) を作り、EventBridge Pipes `s026191-lab-ai-jobs-pipe` で SQS → ECSタスク起動をつなぐ。
4. **CI/CD編**: このフォルダをそのまま GitHub リポジトリ `doc-summarizer` の正本にできます (`Dockerfile` と `buildspec.yml` が直下にある構成)。`buildspec.yml` は API イメージ用、`buildspec-worker.yml` はワーカーイメージ用です（CodeBuildの2つ目のプロジェクトで buildspec にこのファイルを指定）。

タスク定義のJSON見本 (`ecs-task-definition-*.example.json`) は参考用です。本編の手順はコンソールGUIのフォーム入力が前提なので、値の確認に使ってください。

## 注意

- BedrockのモデルIDは提供元とリージョンで異なります。Phase 0 で自分の環境のものをコンソールで確認し、`BEDROCK_MODEL_ID` に入れてください。未設定のままECSで動かすと、ワーカーは簡易抽出にフォールバックします (実習でBedrock連携を確認する場合は必ず設定すること)。
- ALBの公開範囲 (0.0.0.0/0) や片付け手順はシナリオ本編 Phase 1 / 最終Phase の注意に従ってください。このアプリ自体に認証はありません。
