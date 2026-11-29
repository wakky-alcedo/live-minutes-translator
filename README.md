# live-minutes-translator

日本語・English・中文の三言語で、議事録をリアルタイムに共有・翻訳する Web アプリです。
どの言語のページに書いても、その行が原文になり、残り2言語に行単位で翻訳されます。
翻訳は deskmini 上のローカル LLM（llama.cpp）で行い、外部からは Cloudflare Tunnel と Cloudflare Access を通して使います。

もとになった claude.ai のアーティファクト「三言語議事録」(runtime contract 0.2.90) のスナップショットは `legacy/index.html` に残してあります（挙動の基準）。

## 構成

```
ブラウザ ─HTTPS/WSS─> Cloudflare Access ─> Tunnel ─> cloudflared（外向き接続のみ）
                                                        │
                                            127.0.0.1:8790  app（Node 22）
                                               ├ Access JWT の検証（すべての HTTP と WebSocket のアップグレード）
                                               ├ 保存：SQLite（data/minutes.db）、画像（data/img/）
                                               ├ 同期：WebSocket で全画面へ配信
                                               └ 翻訳キュー（1件ずつ）─> 127.0.0.1:8080 llama-server
```

| パス | 内容 |
| --- | --- |
| `public/` | 画面（`index.html`、`app.mjs` は legacy のエディタをそのまま移植し、ドキュメント一覧・タブ・見出し一覧・版の履歴を追加）、同期クライアント `sync.mjs`、行モデル `line.mjs`（サーバーと共用） |
| `server/main.mjs` | 起動、HTTP、WebSocket のアップグレード |
| `server/auth.mjs` | Access JWT の検証、Origin の確認、ログ用の匿名 ID |
| `server/store.mjs` | SQLite（ドキュメント、タブ、行、版） |
| `server/hub.mjs` | 同期（メッセージの処理と配信）、誰が開いているか |
| `server/mcp.mjs` | MCP（AI アシスタント向けの入口） |
| `server/queue.mjs` | 翻訳キュー、レート制限、バージョン照合 |
| `server/llm/` | LLM 接続層（差し替え可能）と、返答の読み取り |
| `config/llm.profiles.json`, `config/prompts/` | モデルごとの設定とプロンプト |
| `eval/` | 評価用の文と評価スクリプト |
| `compose.yaml`, `Dockerfile` | llama-server、app、cloudflared |
| `scripts/check-public.sh` | 公開後の拒否の確認 |
| `test/` | 単体テスト（`npm test`）と、ブラウザでの確認（`test/e2e/run.sh`） |

## 引き継いだ挙動

- 1行が1単位。どの言語のページに書いても、その行が原文になり、残り2言語へ翻訳されます。
- 行頭の記号（`#`、`-`、`1.`、`>`）と字下げは翻訳せず、全言語で共通です。記号だけの変更では再翻訳しません。
- 確定のタイミングは、カーソルが別の行へ移ったとき、または入力が止まって設定秒数（3/5/10秒、しない）がたったときです。IME 入力中は確定しません。
- 翻訳の入力は、対象行と、直前の最大4行（文脈用）です。
- 行ごとにバージョン番号を持ち、翻訳結果を書き戻す前に照合します。翻訳中に原文が再編集されていれば、古い訳は捨てます。
- 行の左端の点で、翻訳中・翻訳待ち（訳が古い）・翻訳失敗を示します。「まとめて再翻訳」があります。
- 日本語・English・中文の各ページと、3言語並列（同じ行の高さをそろえる）。
- Markdown 保存（言語別、3言語並列）、タブを空にする（2段階確認。以前の「すべて削除」）。

### 現行から変えたところ

- **翻訳はサーバーで行います。** 画面は確定した行を送るだけです。翻訳中かどうかは全員の画面に表示されます。サーバーを再起動すると、翻訳待ちの行の翻訳を自動で再開します。
- **「翻訳：速さ優先／品質優先」の切り替えは外しました。** モデルは1つです。
- **未送信の行は端末に残ります。** 接続が切れているあいだに書いた行は localStorage に保存し、再接続したときに送ります。画面の上部に「未送信 N」と表示されます。
- 1行が `MAX_LINE_CHARS`（既定 500 文字）を超えると、保存はしますが翻訳はしません（翻訳失敗の点が付きます）。4000 文字を超える行は保存しません。
- **行の中の書式（`**太字**`、`*斜体*`、`~~取り消し~~`、`` `コード` ``、`[文字](URL)`）を表示します。** ショートカットは Ctrl+B / I / Shift+X / ` / K です（Mac は ⌘ も可）。リンクは Ctrl+クリック（Mac は ⌘+クリック）で新しいタブに開きます（http、https、mailto だけ）。カーソルのない行では記号を隠します。記号は訳文にも残ります（PLaMo 3 Translate で確認）。ブラウザ独自の書式（`<b>` など）は入れません。
- **画面の表示言語（ボタン、メッセージ、書き方）を日本語・英語・中国語から選べます。** 初めて開いたときはブラウザの言語に合わせ（日本語・中国語・英語以外は英語）、画面上部で選ぶとブラウザに保存します。議事録の言語とは別の設定です。翻訳失敗の理由は、サーバーがコードで送り、画面の言語で表示します。
- **ライト・ダークは画面上部のスイッチで切り替えます。** 一度も切り替えていないブラウザでは、開いたときの OS の設定に合わせます。切り替えると、その選択をブラウザに保存し、次に開いたときも使います。
- **起動時にモデルを読み込みます。** llama-server は最初の要求でモデルを読み込むため、1回目が `LLM_TIMEOUT_MS` を超えて失敗していました（2B で約1分）。app は起動すると小さな翻訳を1回送って、読み込みが済むまで翻訳を待たせます（最長 `LLM_WARMUP_MS`、既定 5 分）。
- **時間切れ・接続失敗の言語は、1回だけ自動でやり直します。** 訳せた言語はやり直しません。
- **画像を貼り付けられます（Ctrl+V）。** PNG・JPEG・GIF・WebP、1枚 5MB まで（`MAX_IMAGE_MB`）。SVG はスクリプトを含められるため受け付けません。種類はブラウザの申告ではなく、ファイルの先頭のバイトで判定します。
  - 画像は `data/img/<SHA-256>.<拡張子>` に保存し、行には `![](img/<SHA-256>.png)` と書きます。この行は翻訳せず、3言語とも同じ画像を表示します。翻訳の文脈にも入れません。
  - アップロード（`POST /api/img`）と表示（`GET /img/…`）には、ほかの要求と同じログインが必要です。アップロードでは、`Origin` が自分のホスト名であることも確かめます。ほかのサイトから、ログイン中のブラウザを使って送らせないためです。
  - 行からも版の履歴からも消えた画像は、10分たってから削除します（起動時、1時間ごと、タブを空にした後）。
  - クリップボードに文字もあるとき（表計算ソフトのセルは画像も一緒に入る）は、文字を貼り付けます。
  - 画像の行は、クリックして Backspace（または Delete）で消えます。
  - 画像を含む議事録の「Markdownで保存」は、`.md` と `img/` を入れた zip になります。画像がなければ、これまでどおり `.md` です。

## セットアップ

前提として、Docker（Compose v2）を使います。開発やテストには Node.js 22.13 以上も使います。

```sh
git clone https://github.com/wakky-alcedo/live-minutes-translator.git
cd live-minutes-translator
cp .env.example .env        # 値を埋める（下の「外部公開」を参照）。.env はコミットしない
mkdir -p models data       # data は自分の持ち物として先に作る（app はこの uid で動く。既定 1000、APP_UID / APP_GID で変更）
```

### モデルの取得

`models/` に GGUF を置きます。llama-server は router mode で動き、リクエストの `model` 名（ファイル名から `.gguf` を除いたもの）で切り替えます。メモリに載せるのは常に1つだけです。

```sh
cd models
# 既定：PLaMo 3 Translate 2B（約 1.6 GB）
curl -L -O https://huggingface.co/pfnet/plamo-3-translate-2b-GGUF/resolve/main/plamo-3-translate-2b-Q4_K_M.gguf
# 遅いと感じたら：PLaMo 3 Translate 0.8B（約 0.6 GB。.env で LLM_PROFILE=plamo3-0.8b）
curl -L -O https://huggingface.co/pfnet/plamo-3-translate-0.8b-GGUF/resolve/main/plamo-3-translate-0.8b-Q4_K_M.gguf
# 比較用（任意）
curl -L -O https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/resolve/main/Hy-MT2-1.8B-Q4_K_M.gguf
curl -L -O https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/main/Qwen3.5-2B-Q4_K_M.gguf
curl -L -O https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf
```

ライセンスは各モデルカードで確認してください。Hy-MT2 は Apache-2.0、PLaMo 3 Translate は PLaMo Community License（個人・非商用は無料。商用は条件あり）、Qwen3.5 は各リポジトリの記載に従います。

## 起動

```sh
docker compose up -d --build                 # llama-server と app
docker compose logs -f app                   # ログ
docker compose --profile tunnel up -d        # cloudflared も（Access を作ってから。下の手順を参照）
```

app も llama-server も `127.0.0.1` だけで待ち受け、ポートは公開しません（`network_mode: host`）。LAN から直接はつながりません。LAN 内の人も、公開ホスト名から Access でログインして使います。

### 開発（ログインなし）

```sh
npm install
LLM_PROFILE=fake npm run dev        # http://127.0.0.1:8791 （翻訳は "[en] 原文" を返す偽物）
npm run dev                          # 本物の LLM を使う（llama-server が 127.0.0.1:8080 で動いていること）
```

`DEV_NO_AUTH=1` は既定でオフです。オンにすると、通常のポート（`APP_PORT`）とは別の `DEV_PORT`（既定 8791）に、ログインなしの待ち受けを追加します。

- cloudflared が同じマシンにいると、トンネル経由の要求も送信元が 127.0.0.1 になります。そのため送信元アドレスでは区別できません。代わりに、**トンネルは必ず `APP_PORT` に向けます**。
- 開発用ポートは、Cloudflare を通ったことを示すヘッダー（`Cf-Ray`、`Cf-Connecting-IP`、`Cf-Access-Jwt-Assertion` など）が付いた要求を拒否します。
- Access の設定（`ACCESS_*`）が空のときは、通常のポートは開きません。

### ドキュメント、タブ、見出し一覧、版の履歴

Google ドキュメントに近い使い方ができるようにしました。

- **トップ画面はドキュメント一覧です。** 更新の新しい順に並び、検索できます。「新しいドキュメント」で作ると、タイトルにカーソルが入ります。タイトルは画面上部でいつでも変えられます。左上の「三言語議事録」で一覧に戻ります。
- **ゴミ箱。** 一覧の「⋯」から「ゴミ箱へ移動」（2段階確認）。開いている人は一覧に戻されます。ゴミ箱から元に戻せて、30日たつと完全に削除します（版の履歴も一緒に消えます）。
- **タブ。** ドキュメントごとに複数のタブを持てます。左の欄の「+」で追加、名前のダブルクリック（または「⋯」）で名前の変更・並べ替え・削除。タブごとに行は別々で、翻訳の文脈もタブの中だけです。同期もタブ単位で、ほかのタブの編集は届きません。
- **見出し一覧。** 左の欄の、開いているタブの下に見出し（`#`〜`######`）が並びます。入力に合わせて更新され、クリックでその見出しへ移動し、今見ている部分の見出しに印が付きます。左の欄は ☰ で隠せます（ブラウザに保存）。幅の狭い画面では、☰ で引き出して使います。
- **見出しへのリンク。** 文中に `[文字](#<見出しの行ID>)` の形で入ります。行IDは言語や編集で変わらないので、訳文でも同じ見出しを指します。
  - 入れ方は2つ：`Ctrl+Shift+K`（すべてのタブの見出しから検索して選ぶ）、または見出し一覧の 🔗 ボタン（カーソル位置に入る）。文字を選んでいれば、その文字がリンクになります。
  - カーソルのない行のリンクは、1回クリックで飛びます（別のタブの見出しなら、そのタブを開いて飛びます）。編集中の行では Ctrl+クリック。
  - 「Markdownで保存」では、同じタブの見出しへのリンクを GitHub 形式のアンカー（`#見出しの文字`）に書き換えます。
- **版の履歴。** 画面上部の「版の履歴」で開きます。版はドキュメント全体（すべてのタブ）を丸ごと保存したものです。
  - 自動で保存：編集が2分止まったとき（`VERSION_QUIET_SEC`）、続けて編集していても10分ごと（`VERSION_MAX_SEC`）。中身が同じなら増やしません。
  - タブの削除、タブを空にする、ゴミ箱へ移す、復元、の前の状態も必ず残ります。
  - 名前を付けて保存でき、名前を付けた版は消えません。名前のない版は、ドキュメントごとに新しい `KEEP_VERSIONS`（既定 200）件を残します。
  - 版を選ぶと読み取り専用で表示します（タブの切り替え、言語・3言語並列も可）。「この版を復元」（2段階確認）で、ドキュメント全体がその版に戻ります。訳が足りない行は翻訳し直します。
  - 版に残っている画像は、行から消えても削除しません（復元したときに表示できるように）。
  - **変更の表示。** 版を選ぶと、その前の版から追加された行（緑）・変わった行（黄）・削除された行（赤の取り消し線）に印を付けます。変わった行にマウスを置くと、変更前の文と編集した人が出ます。変わったタブには点が付きます。「変更を表示」で切り替えられます（ブラウザに保存）。訳だけが届いた行は「変更」に数えません。
  - **編集した人。** 各版に、前の版からその版までに編集した人の名前が付きます（一覧と表示の両方）。行ごとにも、最後に原文を書いた人を残します。
- **誰が開いているか。** 同じドキュメントを開いている人の丸いアイコンが、タイトルの横に出ます（別のタブにいる人は薄く表示）。クリックすると、その人のいる行へ移動します。左の欄のタブの横にも、そのタブにいる人の色の点が出ます。
  - 同じタブにいる人のカーソルと選択範囲を、名前付きの色で表示します。3言語並列では、その人が書いている言語の列にカーソル、ほかの列にはその行の横に色の線を出します。
  - 名前は、Cloudflare Access ならメールアドレスの `@` より前、Tailscale ならログイン名の `@` より前、開発用は `?as=` の名前です。メールアドレス全体はほかの人に送りません。
- **スマホ。** ☰ でタブと見出し一覧を引き出します。入力確定の秒数・ダーク・表示言語・Markdown保存・タブを空にする、は「⋯」の中にまとめています。
- URL は `#/<タブID>/<ja|en|zh|all>` です。以前の `#ja` などのリンクは、そのブラウザで最後に開いたタブを開きます。
- **以前のデータは、初回起動時に「議事録」というドキュメントの「タブ 1」へ自動で移します。**

画面で別の利用者として試すには、`http://127.0.0.1:8791/?as=alice` のように `as` を付けます。

### テスト

```sh
npm test               # JWT 検証（署名・iss・aud・exp・アルゴリズム）、Origin、同期、キュー、LLM 層の読み取り、ドキュメント・タブ・版（以前のデータの移行を含む）
test/e2e/run.sh        # Playwright の Docker イメージで、2画面の同期、切断中の編集、書式のショートカット、ダークモードのスイッチ、表示言語の切り替え、画像の貼り付け、Markdown 保存（zip）、タブを空にする、
                       # ドキュメント一覧・ゴミ箱、タブ、見出し一覧、見出しへのリンク、版の履歴と復元
E2E=docs.mjs test/e2e/run.sh   # 一部だけ（browser.mjs / images.mjs / docs.mjs）
test/e2e/run.sh translate   # 本物の LLM で翻訳（llm コンテナが必要。ホストのネットワークを使う）
```

`translate` は、app と llama-server のあいだにテスト用のプロキシを挟み、LLM が止まった・応答しない場合も実際に起こして確かめます。所要は 2B で約1分半です。確かめる内容は次のとおりです。

- 日本語・英語の行が残り2言語へ訳されること。見出し・箇条書きの記号と、行の中の書式記号が訳文に残ること。
- 直前の行が文脈として送られること。行の中の指示に従わず、訳すだけであること。
- 記号だけの変更で LLM を呼ばないこと。翻訳中に原文を直すと古い訳を捨て、新しい版を訳すこと。
- 起動時のモデル読み込み、時間切れの自動やり直し、LLM 停止時の失敗表示と「まとめて再翻訳」、長すぎる行、再起動後の再開。
- 3言語の Markdown 保存に訳が入ること。サーバーのログに本文が出ないこと。

## LLM の差し替え

接続先、モデル、プロンプト形式は `config/llm.profiles.json` のプロファイルで決まります。環境変数で上書きできます。

| 変数 | 意味 |
| --- | --- |
| `LLM_PROFILE` | 使うプロファイル名（既定はファイルの `default`）。`fake` で LLM なし |
| `LLM_BASE_URL` | OpenAI 互換サーバーの URL（既定 `http://127.0.0.1:8080`） |
| `LLM_MODEL` | `model` に渡す名前を上書き |
| `LLM_PROFILES_FILE` | 別のプロファイルファイル |
| `LLM_TIMEOUT_MS` | 1回の呼び出しのタイムアウト（既定 60000） |
| `LLM_WARMUP_MS` | 起動時のモデル読み込みを待つ上限（既定 300000） |

プロファイルの `mode` は3種類あります。

| mode | 呼び出し | 向いているモデル |
| --- | --- | --- |
| `chat-single` | 言語ごとに `/v1/chat/completions` を1回 | 翻訳特化モデル（Hy-MT2、PLaMo 3 Translate） |
| `chat-json` | 1回で `{"en": "...", "zh": "..."}`。JSON Schema で出力を縛る | 汎用モデル（Qwen など）。現行のプロンプトを引き継ぐ |
| `completion` | 言語ごとに `/completion` へ生のプロンプト | 特殊トークンを手で組む必要がある形式 |

テンプレート（`system` / `user` / `prompt`。`*_file` で `config/prompts/` のファイルを指定できます）で使える置き換えは次のとおりです。

- `{text}` 対象行、`{context}` 直前の行（改行区切り）、`{context_bar}` 直前の行（`| ` 付き）
- `{src}` `{tgt}` 言語コード、`{src_code}` `{tgt_code}`（`lang_codes` で変換したもの。例：PLaMo の `zh-hans`）
- `{src_name}` `{tgt_name}` 英語の言語名、`{src_name_zh}` `{tgt_name_zh}` 中国語の言語名
- `{kind_word}` 行の種類、`{targets_names}` `{json_shape}`（`chat-json` 用）
- `{?context}…{/context}` は文脈があるときだけ、`{?no_context}…{/no_context}` は文脈がないときだけ入ります

置き換えは1回だけ行うので、行の本文に `{context}` などが書かれていても展開されません。`params` は API にそのまま渡し、文字列の中の置き換えも効きます（例：PLaMo の `chat_template_kwargs`）。

返答は次のように読み取ります。

- 思考ブロック、コードフェンス、「Translation:」のようなラベル、原文にない引用符は取り除きます。
- 最初の1行だけを使います。
- 空の出力、`max_tokens` で切れた出力、原文に比べて長すぎる出力、プロンプトの断片を含む出力は、失敗として扱います。

行の中の指示には従わず、翻訳だけを行います。汎用モデルではプロンプトの規則で、翻訳特化モデルではモデルの性質で守らせます。評価の ⚠ の行で確かめられます。

別のモデルを使うには、GGUF を `models/` に置き、プロファイルを足して `LLM_PROFILE` を変え、`docker compose up -d app` で再起動します。llama.cpp 以外のサーバー（Ollama、vLLM など）でも、OpenAI 互換の API があれば `LLM_BASE_URL` で指定できます。

## 評価

`eval/lines.json` は、日本語・英語・中国語を手でそろえた議事録の25行です。見出し、箇条書き、数字、日付、コード、人名を含み、行の中に指示を書いた行も2行あります。

```sh
docker compose up -d llm
npm run eval -- --profiles hy-mt2-1.8b,plamo3-2b      # 省略するとすべてのプロファイル
npm run eval -- --src ja --limit 10                    # 原文を日本語だけ、先頭10行だけ
```

- すべての行を、原文の各言語から残りの2言語へ訳します。文脈の渡し方はアプリと同じです。
- `eval/results/<時刻>.md` に、所要時間（1行2言語分の平均・中央値・90%）、失敗数、chrF（参照訳との文字 n-gram 一致、0〜100）と、全行の訳を並べた表を出します。
- chrF はあくまで目安です。訳を並べた表を読んで判断してください。
- 最初の1件はモデルの読み込みを含むので、「読込」として別に計ります。

### 結果（deskmini の VM、4 vCPU、CPU のみ）

2026-11-17 に測定しました。環境は、llama.cpp build 12464、Q4_K_M、4 スレッド、CPU のみです。25 行 × 原文 3 言語で、1 モデルあたり 75 行（150 訳）です。所要時間は、1 行を 2 言語へ訳す合計です。

| プロファイル | 平均 | 90% | 失敗 | chrF | ja→en | ja→zh | en→ja | en→zh | zh→ja | zh→en | 行の中の指示（6 回） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `plamo3-0.8b` | **1.4 秒** | 1.7 秒 | 0 | 54.4 | 59.5 | 64.7 | 44.9 | 45.0 | 55.4 | 56.8 | 6 回とも訳した |
| `plamo3-2b` | 4.8 秒 | 6.0 秒 | 0 | **58.9** | 62.8 | 69.1 | 49.0 | 53.9 | 58.7 | 59.9 | 6 回とも訳した |
| `hy-mt2-1.8b` | 4.7 秒 | 5.8 秒 | 0 | 48.5 | 62.4 | 58.0 | 29.9 | 41.1 | 45.0 | 54.7 | 3 回、指示に従った（「OK」だけ、「Meeting Summary」） |
| `qwen3.5-4b` | 14.5 秒 | 17.2 秒 | 0 | 47.0 | 58.1 | 55.6 | 31.4 | 39.1 | 43.7 | 54.2 | 4 回崩れた（文脈の行やプロンプトの文を訳した） |
| `qwen3.5-2b` | 6.9 秒 | 11.1 秒 | 9 | 22.7 | 32.1 | 21.3 | 18.4 | 19.7 | 15.9 | 28.9 | 崩れた（文脈の行を訳すことが多い） |

訳を読んで気づいたこと：

- **PLaMo 3 Translate は、2B も 0.8B も、議事録らしい簡潔な訳を返します。** 2B のほうが少し自然です。両方に共通する誤りもあり、中国語の「咨询」（問い合わせ）を「コンサル」や「説明会」と訳しました。行の中の指示は、6 回とも指示文として訳し、従いませんでした。
- **Hy-MT2 は、原文が英語・中国語の指示文に従ってしまいます。** 文脈として渡した前の行の内容を、訳に混ぜたこともありました（ja→zh の #9）。
- **Qwen3.5 は、`chat-json` 方式だと、対象の行と文脈を取り違えます。** 4B は遅すぎます。
- 日本語への訳（en→ja、zh→ja）は、どのモデルでも chrF が低めです。ただし、参照訳と言い回しが違うだけのものが多く、誤訳は少数でした。

評価の全文（行ごとの訳を並べた表）は、`npm run eval` で `eval/results/` に出力されます。`eval/results/` はコミットしません。

モデルを `models/` に足したら、`docker compose restart llm` で llama-server を再起動してください。llama-server がモデルの一覧を読むのは起動時だけです。

## tailnet 内で使う（Tailscale serve）

Cloudflare で公開する前に、自分の tailnet の端末からだけ使う方法です。`tailscale serve` が tailnet からの HTTPS を `127.0.0.1:TS_PORT` へ中継します。アプリは引き続き 127.0.0.1 だけで待ち受けます。

1. Tailscale の管理画面で、HTTPS 証明書（MagicDNS）と Serve を有効にします。
2. `.env` に次を書きます。

   ```sh
   TAILSCALE_ACCESS=1
   TS_PORT=8792
   TS_HOSTNAME=<machine>.<tailnet>.ts.net      # tailscale status --json の Self.DNSName（末尾の . は不要）
   TS_ALLOWED_LOGINS=                           # 空なら tailnet の全ユーザー。絞るならカンマ区切りのログイン名
   ```

3. `docker compose up -d` で app を起動し直します。
4. serve を設定します（root が必要です。設定は再起動後も残ります）。

   ```sh
   sudo tailscale serve --bg --https=443 http://127.0.0.1:8792
   tailscale serve status
   ```

5. tailnet の端末で `https://<machine>.<tailnet>.ts.net/` を開きます。

この経路の検証は次のとおりです。

- serve は `Tailscale-User-Login` ヘッダーで利用者を伝えます。クライアントが同名のヘッダーを送っても、serve が消します。ヘッダーがない要求（tagged デバイスからの要求、serve を通らない要求）は 401 です。
- Cloudflare 由来のヘッダー（`Cf-Ray` など）が付いた要求は拒否します。トンネルを誤ってこのポートに向けても通りません。
- WebSocket の `Origin` は `https://TS_HOSTNAME` でなければ 403 です。
- 注意：127.0.0.1:8792 に直接つなげるプロセス（このマシンの上のもの）は、ヘッダーを偽れます。このマシンを他人と共有しない前提です。

やめるときは `sudo tailscale serve --https=443 off` を実行し、`.env` を `TAILSCALE_ACCESS=0` に戻します。

## AI アシスタントから使う（MCP）

Claude Code などの MCP クライアントから、議事録を読んだり書いたりできます。MCP の Streamable HTTP（`POST /mcp`、JSON-RPC）で、専用のポート（`127.0.0.1:MCP_PORT`、既定 8794）で待ち受けます。

1. `.env` にトークンを書き、app を起動し直します（`MCP_TOKEN` を書かなければ、このポートは開きません）。

   ```sh
   echo "MCP_TOKEN=$(openssl rand -hex 32)" >> .env
   docker compose up -d app
   ```

2. このマシンの Claude Code に登録します（トークンは `.env` から読むので、画面にもシェルの履歴にも残りません）。

   ```sh
   claude mcp add --transport http minutes http://127.0.0.1:8794/mcp \
     --header "Authorization: Bearer $(sed -n 's/^MCP_TOKEN=//p' .env)"
   ```

   スコープを付けなければ、このディレクトリでだけ使えます。どこからでも使うなら `--scope user` を付けます。

3. 「最新の議事録を英語で要約して」「第3回の議題タブに決定事項を3行追加して」のように頼みます。

ツールは次のとおりです。

| ツール | 内容 |
| --- | --- |
| `list_documents` | ドキュメントとタブの一覧 |
| `read_document` | ドキュメント（またはタブ）を1つの言語の Markdown で読む。`with_ids` で行IDつき（編集に使う）。訳がまだの行は原文で、印を付けて返す |
| `search` | 全ドキュメントから、どれかの言語に文字を含む行を探す |
| `add_lines` | 行を足す（末尾、ある行の後ろ、先頭）。書いた言語が原文になり、残り2言語に翻訳される |
| `update_line` / `delete_lines` | 行を書き換える / 消す |
| `create_document` / `add_tab` | ドキュメント / タブを作る |
| `list_versions` / `save_version` | 版の一覧 / 名前を付けて保存 |

- MCP からの編集も、画面からの編集と同じ処理を通ります。開いている人の画面にすぐ出て、翻訳され、版の履歴には `MCP_NAME`（既定 `MCP`）の名前で残ります。間違えて書き換えても、版の履歴から戻せます。
- 翻訳の回数の上限は、MCP には掛けません（`add_lines` は1回 200 行まで）。トークンを知っている人だけが使える前提です。
- 検証：`Authorization: Bearer <MCP_TOKEN>` が違えば 401（定数時間で比較）。ブラウザからの要求（`Origin` 付き）は 403、Cloudflare 由来のヘッダーが付いた要求は 401 です。トンネルは向けないでください。
- ほかの端末から使うときは、tailnet の中だけに出します（例：`sudo tailscale serve --bg --https=8794 http://127.0.0.1:8794`、URL は `https://<machine>.<tailnet>.ts.net:8794/mcp`）。トークンは必要なままです。claude.ai の「コネクタ」から使うには、インターネットへの公開と OAuth が要るので、まだ対応していません。

## 外部公開（Cloudflare Tunnel と Access）

ホスト名、チーム名、AUD タグ、トンネルのトークンは `.env` に書きます。`.env` は `.gitignore` 済みなので、コミットされません。

**順番が大事です。Access のアプリケーションを先に作り、トンネルのルート（公開ホスト名）は最後に付けます。** Access がない状態でルートを付けると、ログインなしで公開されてしまいます。アプリ自身も JWT を検証するので、その場合でも中身は 401 になります。

### 1. Access のアプリケーションを作る

Cloudflare ダッシュボードの **Zero Trust** を開き、次の順に設定します。

1. **Settings** で、Team name を確認します。`https://<team>.cloudflareaccess.com` を `.env` の `ACCESS_TEAM_DOMAIN` に入れます。
2. **Integrations > Identity providers** で、使う IdP を追加します（One-time PIN、Google など）。
3. **Access controls > Applications > Add an application > Self-hosted** を選び、次のように設定します。
   - Application domain：公開するホスト名（例 `minutes.example.com`）。これを `.env` の `PUBLIC_HOSTNAME` に入れます。
   - Session Duration：会議の長さに合わせます（例 12h / 24h）。期限が来ると JWT が切れます。
   - Login methods：2 で追加した IdP だけを有効にします。
4. ポリシーを1つ作ります。Action は **Allow**、Include の **Emails** に、許可するメールアドレスだけを並べます。ほかのルールは足しません。Access は、どのポリシーにも当てはまらない人を拒否します。
5. 保存したら、アプリケーションの **Basic information** にある **Application Audience (AUD) Tag** をコピーし、`.env` の `ACCESS_AUD` に入れます。

### 2. トンネルを作る（このアプリ専用。ルートはまだ付けない）

1. **Networks > Connectors > Cloudflare Tunnels > Create a tunnel > Cloudflared** でトンネルを作り、名前を付けます。
2. 表示されたトークンを、`.env` の `CLOUDFLARE_TUNNEL_TOKEN` に入れます。ここでは Public hostname を**まだ追加しません**。
3. `docker compose up -d --build`、続けて `docker compose --profile tunnel up -d` を実行します。ダッシュボードでトンネルが HEALTHY になることを確かめます。
4. origin が JWT なしで拒否することを確かめます（`scripts/check-public.sh` の 4〜5 と同じ内容です）。

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8790/    # 401
   ```

### 3. ルートを付ける

1. トンネルの **Published application routes**（Public hostname）に、`PUBLIC_HOSTNAME` → Service `http://127.0.0.1:8790` を追加します。
2. 同じ画面の **Additional application settings > Access** で、**Protect with Access**（Enforce Access JWT validation）をオンにし、Team name と AUD tag を入れます。cloudflared も JWT を確認するようになります。アプリ側の検証はそのまま残ります。
3. ゾーンの **Network > WebSockets** がオン（既定）であることを確かめます。

### アプリ側の検証

公式ドキュメント（Validate JWTs、2026-11-02 更新版）に合わせています。

- `Cf-Access-Jwt-Assertion` ヘッダーの JWT だけを見ます。`CF_Authorization` Cookie は渡されるとは限らないので使いません。
- 公開鍵は `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` から取得し、キャッシュします。鍵が入れ替わったときは、知らない `kid` を見て取り直します。
- 確かめる項目は、RS256 の署名、`iss` = チームドメイン、`aud` に AUD タグが入っていること、`exp`（必須）です。
- すべての HTTP 要求と、WebSocket のアップグレード要求で検証します。失敗したら 401 を返し、保存先にも LLM にも触れさせません。
- WebSocket のアップグレードでは、`Origin` が `https://PUBLIC_HOSTNAME` であることも確かめます。違えば 403 です。

### セッションの期限が切れたとき

- WebSocket は、接続時の JWT の `exp` で切断します（close code 4401）。画面は自動で再接続を試みます。
- Access のセッションがまだ有効なら、新しい JWT でそのままつながります。
- 切れていれば、画面に「ログインの有効期限が切れました」と表示されます。「再読み込みしてログイン」を押すと、編集中の行を端末に保存してから再読み込みします。Access のログイン画面が出るので、ログインし直すと、保存した行が送られて確定します。

### 上限

外部からも使えるので、LLM に負荷が集中しないように上限を付けています。

| 変数 | 既定 | 内容 |
| --- | --- | --- |
| `MAX_LINE_CHARS` | 500 | これより長い行は翻訳しない（保存はする） |
| `RATE_PER_MIN` | 60 | 1人（Access の `sub`）あたりの翻訳回数／分 |
| `MAX_PENDING_PER_USER` | 50 | 1人あたりの翻訳待ちの行数 |
| `MAX_LINES` | 5000 | 行数（すべてのドキュメントの合計。ゴミ箱を含む） |
| `MAX_DOCS` | 500 | ドキュメント数 |
| `MAX_TABS_PER_DOC` | 50 | 1ドキュメントのタブ数 |
| `KEEP_VERSIONS` | 200 | 1ドキュメントで残す名前のない版の数 |
| `VERSION_QUIET_SEC` | 120 | 編集がこの秒数止まったら版を保存 |
| `VERSION_MAX_SEC` | 600 | 続けて編集しているときも、この秒数ごとに版を保存 |
| `MCP_TOKEN` / `MCP_PORT` / `MCP_NAME` | なし / 8794 / MCP | MCP の待ち受け（上の「AI アシスタントから使う」） |
| `MAX_IMAGE_MB` | 5 | 画像1枚の大きさ |
| `MAX_IMAGE_TOTAL_MB` | 2048 | 保存する画像の合計 |
| `IMAGES_PER_MIN` | 30 | 1人あたりの画像のアップロード回数／分 |

- キューは人ごとに順番に回します。1人がまとめて貼り付けても、ほかの人の行は待たされません。
- 待っているあいだに同じ行が再編集された場合は、最新の版だけを1回訳します。
- 1つの接続から送れるメッセージは、1分あたり 600 件までです。

### ログ

- 議事録の本文は出しません。出すのは、行の文字数、所要時間、失敗コードだけです。画像は、大きさと種類だけを出します。
- メールアドレスは出しません。利用者は、`LOG_SALT` を付けたハッシュの先頭8桁で表します。

## 動作確認（外部公開）

ルートを付けたあとに、deskmini で次を実行します。

```sh
scripts/check-public.sh
```

確かめる内容は次のとおりです。

1. ログインしていない状態で、公開 URL（`/`、`/api/me`）が Access のログイン画面へリダイレクトされ、アプリに届かないこと。
2. ログインしていない状態で、公開 URL の WebSocket がアップグレードされないこと。
3. 偽の `Cf-Access-Jwt-Assertion` を付けても、公開 URL でログインを求められること。
4. origin（`127.0.0.1:8790`）に JWT なし、または偽の JWT で直接つなぐと、HTTP も WebSocket も 401 になること。
5. LAN のアドレスからは、app にも LLM にもつながらないこと。

ブラウザで、次の2点を手で確かめます。

6. **許可していないメールアドレス**でログインすると、Access に拒否されること。One-time PIN の場合は、コードのメールが届きません。
7. 許可したアドレスでログインし、2つの端末（片方は LAN の外、例えばスマートフォンのモバイル回線）で同時に開いて、行が同期されることと、翻訳が返ることを確かめます。WebSocket が Access と Tunnel を通るかの確認を兼ねます。ブラウザの開発者ツールの Network で `/ws` が 101 になり、そのまま保たれていれば成功です。

| 項目 | 結果 |
| --- | --- |
| 1〜5（`check-public.sh`） | すべて通過（2026-11-28）。ルートを付けた直後の1回目だけ `/` が応答なし（DNS 反映待ち）、再実行で通過 |
| 6 許可していないアドレス | 未実施 |
| 7 WebSocket（Access + Tunnel 経由） | 未実施 |

tailnet 経由（Tailscale serve）の確認結果（2026-11-17）：

| 項目 | 結果 |
| --- | --- |
| serve 経由の `/`、`/api/me` | 200 |
| 127.0.0.1:8792 に ID ヘッダーなし | 401 |
| ID ヘッダーを偽り、`Cf-Ray` 付き | 401 |
| Tailscale の IP、LAN の IP の 8792 番 | つながらない |
| serve 経由の WebSocket（正しい Origin） | 接続、スナップショット受信 |
| serve 経由の WebSocket（他の Origin、Origin なし） | 403 |
| 2つの端末での同期と翻訳 | 未実施 |

WebSocket が切れやすい場合、サーバーは 25 秒ごとに ping を送ってアイドルによる切断を防いでいます。それでも駄目な場合は、同期の通信を SSE と POST に切り替えます（`public/sync.mjs` と `server/hub.mjs` の通信部分だけの変更で済む作りです）。

## 書き方

| 入力 | 意味 |
| --- | --- |
| `# ` `## ` `### ` | 見出し |
| `- ` | 箇条書き（`Enter` で続行、空項目で `Enter` で解除、`Tab` / `Shift+Tab` で字下げ） |
| `1. ` | 番号付きリスト（番号は自動で増える） |
| `> ` | 引用 |
