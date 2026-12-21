<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.svg">
    <img alt="google-trends-for-agent" src="docs/assets/logo-light.svg" width="420">
  </picture>
</p>

<p align="center"><b>AI エージェント、CLI &amp; MCP 向けの無料・オープンソース (MIT) の <code>pytrends</code> 代替 — 64 個の Google Ads アンカーで較正した実際の1日あたり検索ボリューム。</b></p>

<p align="center"><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a> | 日本語 | <a href="https://meka.im/google-trends-for-agent">インタラクティブデモ &amp; 64 アンカー</a> | <a href="https://x.com/hey_boyce">X (@hey_boyce)</a></p>

<p align="center"><a href="https://github.com/meka-im/google-trends-for-agent/actions/workflows/ci.yml"><img src="https://github.com/meka-im/google-trends-for-agent/actions/workflows/ci.yml/badge.svg" alt="CI"></a> <a href="https://www.npmjs.com/package/google-trends-for-agent"><img src="https://img.shields.io/npm/v/google-trends-for-agent?style=flat-square&logo=npm&logoColor=white&color=CB3837" alt="npm version"></a> <a href="https://www.npmjs.com/package/google-trends-for-agent"><img src="https://img.shields.io/npm/dm/google-trends-for-agent?style=flat-square&logo=npm&logoColor=white&color=CB3837" alt="npm downloads"></a> <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square" alt="MIT license"></a> <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20"></a> <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript strict"> <a href="https://x.com/hey_boyce"><img src="https://img.shields.io/badge/X-@hey__boyce-000000?style=flat-square&logo=x&logoColor=white" alt="X で @hey_boyce をフォロー"></a> <a href="https://glama.ai/mcp/servers/meka-im/google-trends-for-agent"><img src="https://glama.ai/mcp/servers/meka-im/google-trends-for-agent/badges/score.svg" alt="Glama MCP Server" height="20"></a> <a href="https://apify.com/meka.im/google-trends-for-agent?fpr=meka"><img src="https://img.shields.io/badge/Apify%20Store-google--trends--for--agent-97D700?style=flat-square" alt="Apify Store"></a> <img src="https://img.shields.io/badge/status-unofficial-orange?style=flat-square" alt="Unofficial"></p>

`google-trends-for-agent` (`gtfa`) は、アーカイブ済みの [`pytrends`](https://github.com/GeneralMills/pytrends) ライブラリに代わる、モダンなオープンソース (MIT) の代替実装です。AI エージェント、CLI ワークフロー、MCP クライアント向けに構築されています。生の 0–100 の相対曲線や頻繁な HTTP 429 失敗の代わりに、安定した JSON エンベロープ、**較正済みの1日あたり検索ボリューム推定値**（64 個の公開 Google Ads アンカーを使用）、チャート、明示的なエラーコードを返します。

<p align="center">
  <img src="docs/assets/demo-terminal.svg" alt="gtfa snapshot コマンドが Sora 向けにトリミングされた JSON エンベロープを表示するアニメーション" width="800">
</p>
<p align="center"><sub>実際のスナップショット出力をトリミングしたもの。完全なエンベロープには、系列、プライマリおよび過去7日間のトラフィックブロック、関連クエリのコンテキスト、警告、メタデータも含まれます。</sub></p>

> [!WARNING]
> **非公式です。Google と提携しておらず、Google の承認も受けていません。** 本プロジェクトは、予告なく変更または失敗する可能性がある、ドキュメント化されていない公開 Google Trends Web エンドポイントを呼び出します。また、その使用は Google の利用規約と競合する可能性があります。軽量でインタラクティブな分析に使用し、一括スクレイピングや SLA の目的では使用しないでください。

## クイックスタート (Node.js 20+)

自分のローカル IP で `npx` を使ってすぐに実行できます（**`$0` で無制限** — 独自の `HTTPS_PROXY` / `HTTP_PROXY` もクォータ上限なしで尊重します）:

```sh
npx -y -p google-trends-for-agent gtfa snapshot Sora --geo US --json --pretty
```

または npm からグローバルにインストールします（[`google-trends-for-agent`](https://www.npmjs.com/package/google-trends-for-agent)）:

```sh
npm install -g google-trends-for-agent
```

ローカル MCP サーバー (`gtfa-mcp`) を Claude Code、Cursor、Codex、Windsurf に追加します:

<p>
  <a href="https://cursor.com/en/install-mcp?name=google-trends&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIi1wIiwiZ29vZ2xlLXRyZW5kcy1mb3ItYWdlbnQiLCJndGZhLW1jcCJdfQ=="><img src="https://img.shields.io/badge/Install%20MCP-Cursor-000000?style=for-the-badge&logo=cursor&logoColor=white" alt="Install in Cursor"></a>
  <a href="https://vscode.dev/redirect/mcp/install?name=google-trends&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22-p%22%2C%22google-trends-for-agent%22%2C%22gtfa-mcp%22%5D%7D"><img src="https://img.shields.io/badge/Install%20MCP-VS%20Code-007ACC?style=for-the-badge&logo=visualstudiocode&logoColor=white" alt="Install in VS Code"></a>
</p>

```json
{
  "mcpServers": {
    "google-trends": {
      "command": "npx",
      "args": ["-y", "-p", "google-trends-for-agent", "gtfa-mcp"]
    }
  }
}
```

### コマンド & MCP ツール一覧

- **`gtfa snapshot <term>`** (`trends_snapshot`) — 1回の呼び出しで、トレンド曲線、**較正済みの1日あたり検索ボリューム**、関連クエリを取得します。
- **`gtfa ask <term>`** (`trends_ask`) — オプションのアンカー検証 (`--validate`) を備えた、単一語句の素早いモメンタムチェックです。
- **`gtfa compare <a,b,...>`** (`trends_compare`) — 最大5つのキーワードを並べて比較します（1日あたり検索数には `--calibrate`）。
- **`gtfa now`** (`trends_now`) — 最大30か国にわたるリアルタイムの急上昇検索です。

## なぜ `google-trends-for-agent` なのか？

| 機能 | `google-trends-for-agent` (MIT) | `pytrends` (2025年4月にアーカイブ) | 従来の SEO ツール (Ahrefs / Semrush) |
| --- | --- | --- | --- |
| **ステータス & ライセンス** | 積極的にメンテナンス中 · 100% 無料 MIT | アーカイブ済み読み取り専用 (最終 push は2024年) | 有料サブスクリプション ($99–$139+/月) |
| **急上昇キーワード** | リアルタイム取得 (例: `gemini 4 carbon` が `18,000/day`) | 相対 `0–100` のみ | 30日以上 `0` と表示 |
| **1日あたり検索ボリューム** | [64 個の公開 Google Ads アンカー](https://meka.im/google-trends-for-agent#anchors)で較正 | 絶対ボリュームなし | 遅行する月次平均 |
| **HTTP 429 からの回復** | ローカル IP または独自の `HTTPS_PROXY` / `HTTP_PROXY` で **`$0` 無制限** · あるいは1クリックで **Public Open-Source Actor** (`$5/mo` の Apify 無料枠で約 3,000–7,000 クエリ) または **Self-Hosted Actor** (同じ MIT リポジトリ) へ切り替え | 頻繁な `TooManyRequestsError (429)` | クローズドなデータベース |
| **提供形態** | CLI (`gtfa`)、MCP (`gtfa-mcp`)、DeepSeek Harness (`dsh`) プラグイン、Apify Actor | Python スクリプトのみ | Web UI / 有料 API |

### `pytrends` からの移行

| `pytrends` の呼び出し | `google-trends-for-agent` (`gtfa`) での等価な呼び出し |
| --- | --- |
| `pytrends.interest_over_time()` (単一語句) | `gtfa snapshot "cursor" --geo US --json` (較正済みの1日あたりボリューム + 関連クエリを追加) |
| `pytrends.interest_over_time()` (2–5語句) | `gtfa compare "cursor,windsurf,codex" --geo US --calibrate --json` |
| `pytrends.related_queries()` | `gtfa snapshot` に自動で含まれます (`related.top` & `related.rising`) |
| `pytrends.trending_searches(pn='united_states')` | `gtfa now --geo US --json` |
| `TooManyRequestsError: 429` | `HTTPS_PROXY` を設定する (`$0` 無制限)、または住宅用プロキシのローテーションのために `APIFY_TOKEN` とともに `--egress actor-public` を追加する |

完全なウォークスルーはこちらをご覧ください: [Fixing `pytrends` HTTP 429 & Migrating to `google-trends-for-agent`](https://meka.im/blog/pytrends-429-fix-alternative).

## クライアントガイド & 出口ルートの選択

**AI エージェント: [Client Setup Router](docs/clients.md) から始め、インストールやツール呼び出しの前に、利用している正確なホスト向けのガイドを開いてください。**

- [DeepSeek Harness (dsh)](docs/clients/dsh.md) · [GrokBot](docs/clients/grokbot.md) · [Muse](docs/clients/muse.md) · [Dots & Web Agents](docs/clients/dots.md)
- [Claude Code & Desktop](docs/clients/claude.md) · [OpenAI Codex](docs/clients/codex.md) · [Cursor / VS Code / Windsurf / Cline](docs/clients/cursor-vscode.md) · [OpenClaw & CLI](docs/clients/openclaw.md)

| ルート | 実行場所 | 実行方法 |
| --- | --- | --- |
| Local | このマシン | CLI、stdio MCP、またはネイティブ dsh ツール経由の、デフォルト **`$0` 無制限** の直接アクセス (カスタム `HTTPS_PROXY` / `HTTP_PROXY` も尊重) |
| Public Actor | あなたの Apify アカウント | クエリごとに1回実行; 完了時に終了し、デプロイは不要 (`$5/mo` 無料枠) |
| My own Actor | あなたの Apify アカウント | この MIT リポジトリを一度デプロイし、その後オンデマンドで実行 |

**Muse、GrokBot、Dots: デフォルトでは Apify をオンデマンドで使用します**。パブリック Actor または独自デプロイのいずれかを使います。サポートされている場合はマネージドなリモート MCP ゲートウェイを使用するか、クライアントの認証済み Apify コネクタ/API を使用してください。ローカルアクセスは、開発や明示的な直接利用のセットアップ向けに引き続き利用できます。

<p align="left"><a href="https://apify.com/meka.im/google-trends-for-agent?fpr=meka"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/store-button-en-dark.png"><img src="docs/assets/store-button-en.png" alt="Open in Apify Store" width="231" height="44"></picture></a></p>

<a id="deploy-it-yourself"></a>

### 自分でデプロイする

リポジトリをフォークし、Apify Console の Link Git repository でビルドするか、`apify push` を実行します。Server / Standby は無効のままにしてください。dsh では My own Actor を選択し、Apify でサインインして、ビルド済みの Actor を選択します。

公式 main からの既存デプロイについては、dsh の **Update selected Actor** を使用してください。ビルドが完了した後、**Test connection** ではキーワードアクセスと実際の Actor/プラグインのバージョンが別々に表示されます。カスタムまたはピン留めされたソースは Apify Console で更新します。[リリースと受け入れチェックリスト](docs/releasing.md) をご覧ください。

### リモート MCP & クラウド出口オプション

リモート MCP をサポートする Muse、GrokBot、Dots では、Apify のホスト型ゲートウェイを使用し、クライアントで OAuth を完了します:

```json
{
  "mcpServers": {
    "google-trends": {
      "url": "https://mcp.apify.com?tools=meka.im/google-trends-for-agent"
    }
  }
}
```

独自デプロイでは、`tools=` の `meka.im/google-trends-for-agent` をあなたのアカウントの `<username>/<actor-name>` に置き換えてください。そのアカウントがそれへのアクセス権を持っている必要があります。

ゲートウェイは本プロジェクトを Actor ツールとして公開し、Dataset、key-value-store、中止ツールを提供します。一回限りの実行を開始します; 4つの直接的な `trends_*` 名を約束するものではありません。ローカル MCP とネイティブ dsh プラグインが4つの `trends_*` ツールを提供します。通常の `tool` / `terms` Actor 入力については、返された Dataset id を使用して結果を読み取ってください。

Apify の `full_api_access` OAuth スコープは、アカウント全体の API アクセスを許可します。MCP OAuth がないクライアントは、認証情報ストレージ経由で Bearer ヘッダーを設定できます。[Actor リファレンス](.actor/README.md) と [Actor コスト](docs/reference.md#actor-costs) をご覧ください。

CLI は `gtfa` です; `gtfa-mcp` はローカル MCP サーバーを実行します。どちらもデフォルトでは `local` 出口（このマシンのネットワーク）を使用し、Apify のオンデマンドクラウド出口もサポートします（`--egress actor-public` または `--egress actor-own --actor <id>`、あるいは `APIFY_TOKEN` とともに `GTFA_EGRESS` / `GTFA_APIFY_ACTOR`）。これにより、Apify の住宅用プロキシ経由で4つの `trends_*` ツールへ直接アクセスできます:

```json
{
  "mcpServers": {
    "google-trends": {
      "command": "npx",
      "args": ["-y", "-p", "google-trends-for-agent", "gtfa-mcp", "--egress", "actor-public"],
      "env": { "APIFY_TOKEN": "<your-apify-token>" }
    }
  }
}
```

グローバルインストール後 (`npm install -g google-trends-for-agent`) は、起動のたびに `npx` を呼び出さずに、この設定（または `gtfa-mcp` への絶対パス）を直接使用します:

```json
{
  "mcpServers": { "google-trends": { "command": "gtfa-mcp", "args": [] } }
}
```

ローカルの **Streamable HTTP** エンドポイント（`127.0.0.1` にバインド）用:

```sh
npx -y -p google-trends-for-agent gtfa-mcp --http --port 4321   # http://127.0.0.1:4321/mcp
```

<details>
<summary>ソースからのビルド、パッケージング監査メモ &amp; 接続診断</summary>

ローカルの git チェックアウトからビルドします:

```sh
git clone https://github.com/meka-im/google-trends-for-agent.git
cd google-trends-for-agent
npm ci
npm install -g "$(npm pack | tail -1)"
```

ソースチェックアウトはリポジトリのデフォルト `main` ブランチを追跡します。レビュープロセスで不変のソースリビジョンが必要な場合は、移動するブランチに頼るのではなく、公開された npm バージョンまたは git コミットをピン留めしてください。

公開された tarball には監査済みの `apify` 依存関係ツリーがバンドルされており、コンシューマーのインストールで古い脆弱な Apify 推移的依存関係が再解決されることはありません。ルートの npm `overrides` はコンシューマーへ伝播しないため、このバンドルはコンシューマー保護の一部です。ルートには明示的な `@crawlee/core` → `minimatch` `^11.0.1` セキュリティオーバーライド（ロック: `11.0.10`）も適用されています; Crawlee は `^9` を宣言しているため、明示的なオーバーライドが意図的なものであっても、コンシューマーの `npm ls` では範囲警告が表示される場合があります。監査は、ルートツリーと、パックされたアーティファクトのクリーンインストールの両方を対象としています。バンドルによりパッケージサイズは大幅に増加します。

パッケージのダウンロードとデータ取得の両方の接続性を確認します:

```sh
curl -I https://registry.npmjs.org
curl -I https://trends.google.com
```

`npx …` が空の stdout/stderr で非ゼロ終了する場合、gtfa が起動する前に npm パッケージの取得が失敗しています; npm デバッグログ（通常は `~/.npm/_logs/`）を確認してください。**MCP fails to start** は、ハンドシェイク前に npx/npm のエラーまたは EOF が発生したことを意味します。**MCP started but a tool fetch failed** は、ハンドシェイクと `tools/list` は成功したが、ツールが `NETWORK_ERROR`、`RATE_LIMITED`、またはその他のアップストリームエラーを返したことを意味します。後者については `gtfa doctor --json` を使用してください。

</details>

## dsh プラグイン

<p align="center">
  <img src="docs/assets/demo-dsh-install-en.svg" alt="DeepSeek Harness for macOS に google-trends-for-agent をインストールする手順のアニメーション" width="800">
</p>
<p align="center"><sub>DeepSeek Harness (macOS): <b>Plugins → + Install plugin</b> を開き、<code>google-trends-for-agent</code> を直接入力し（npmjs.com の URL ではありません）、再起動してバックエンドを読み込みます。</sub></p>

- **DeepSeek Harness Desktop (macOS):** **Plugins → + Install plugin** を開き、npm パッケージ名 **`google-trends-for-agent`** を直接入力し（完全な `npmjs.com` Web URL を貼り付けないでください）、ワンクリックでインストールします — 手動の `allowBuilds` 編集は不要です。
- **dsh CLI (`dsh web`):** `PATH` 上に **Node >=24.9** と **pnpm >=10** が必要です（dsh は `npm i -g @deepseek-ai/dsh` で、pnpm は `npm i -g pnpm@10` でインストールします; CLI/MCP 単体では Node 20+ のみで十分です）:

```sh
dsh plugin --profile web add google-trends-for-agent
```

プラグインをインストールまたはアップグレードした後は、バックエンドを読み込むために dsh を完全に終了して再び開いてください。プラグイン設定の保存は即座に適用されます。

<details>
<summary>代替案: GitHub <code>main</code> から未リリースのコミットをインストールする</summary>

公開された npm パッケージの代わりに `main` の未リリースコミットをテストするには、GitHub からインストールします:

```sh
dsh plugin --profile web add github:meka-im/google-trends-for-agent
```

初回実行では通常、ビルド承認キーが表示されて失敗します（pnpm ストアにキャッシュされている場合を除く）。表示されたキー（末尾がコミットハッシュのもの）を、既存のすべてのキーを保持したまま、`$DSH_HOME/profiles/web/pnpm-workspace.yaml`（`DSH_HOME` のデフォルトは `~/.dsh`）へ `allowBuilds:` マップエントリとして追加し、再実行します:

```yaml
allowBuilds:
  "google-trends-for-agent@https://codeload.github.com/meka-im/google-trends-for-agent/tar.gz/<commit>": true
```

`allowBuilds:` の下では `onlyBuiltDependencies:` リストではなく `: true` を使用してください; キーは `main` が進むたびに変わります。

</details>

プラグインはインストール後デフォルトで有効化され、4つのネイティブツールと `gtfa` スキルを提供します。**Google Trends** サイドバーパネル内の **Plugin settings**（またはルートピル）をクリックするか、**Plugins → Google Trends → Components → Google Trends / gtfa** を開いて、スタンドアロンの設定ページを開きます。**Egress** の下で **Local (this machine)**、**Public Actor**、または **My own Actor** を選択し、**Save** をクリックします; ログイン自体に Save は不要です。ホストが認証情報サービスを提供している場合、どちらの Actor ルートでも **Sign in with Apify** が利用できます: ページには Apify の公式承認リンクとユーザーコードが表示され、Apify のポーリング間隔（`slow_down` を含む）を尊重しながら2秒ごとに保留中のステータスを確認し、閉じている間は一時停止し、再び開くと再開し、期限切れの試行は再開します。Apify の現在唯一のデバイス OAuth スコープは `full_api_access` です — この Actor やツールに限定されたアクセスではなく、完全な Apify API アクセスです。

設定ページでは3つの出口カードが使用され、その直下に OAuth ステータスと使用状況が表示されます。**Usage details** を展開すると、請求サイクルとプロキシの詳細が表示されます。**Advanced** には、**Calibration baselines**、**Manual Token**（Actor ルートのみ）、**Files and charts** がグループ化されています。**Save** と **Discard** はスクロール中もページの上に浮いて表示されます; **Test connection** は、未保存の Actor または手動トークンの変更を含め、現在の接続を保存せずに確認します。接続確認の横にあるアカウントメニューを使ってサインアウトします。レイアウトはホストのライト/ダークテーマに従い、狭い画面では縦に積み重なります。

認証情報は操作ごとに再解決されます: 保存された OAuth セッションが最初に使用されます; 保存されたものがない場合にのみ、プラグインは保存された設定トークン、次に `APIFY_TOKEN` を使用します。期限切れまたは破損し、更新できない保存済みセッションは、再サインインが必要です; 黙ってフォールバックしたり、成功を報告したりすることはありません。OAuth 認証情報は、ブラウザで見えるステータスやモデルで見えるツールの入出力には入りません; ホスト内部のコードが認証情報サービス経由でそれらを解決します。そのサービスがない場合、OAuth は利用できませんが、ローカル出口、手動トークン、`APIFY_TOKEN` は引き続き動作します。dsh デバイスフローでは、現在のアクセストークンは長期間有効でリフレッシュトークンはありません; 将来の標準的な有効期限/更新レスポンスはプラグインで処理できます。

永続化は、プロファイルとは別の dsh 認証情報サービス/プロバイダー管理ストアに委任されます; バックエンドの場所、レコードキー、スキーマは異なる場合があります。現在のローカルファイルバックプロバイダーは、該当する場合に所有者のみの `0700` ディレクトリと `0600` ファイルのパーミッションを使用します; これは OS キーチェーンや暗号化ストレージではなく、同じ OS ユーザーで実行される他のプロセスがそれを読むのを止めることはできません。手動トークンは引き続き **Advanced / フォールバック** オプションであり、`cordis.patch.yml`（モード `0600`）に平文で保存され、UI では非表示で、ログに記録されず、ブラウザで見えるステータスやモデルで見えるツールの入出力には含まれません。**Cancel** は保留中のフローだけを停止します。**Sign out** は保存された OAuth セッションを削除しますが、プロバイダーのバックエンドに応じて再利用可能なクライアント登録は保持します; クラウド承認を**取り消すものではない**ため、それには Apify Console を使用してください。ルートとライフサイクルの詳細については [dsh プラグインリファレンス](docs/reference.md#dsh-plugin) をご覧ください。

dsh サイドバー（または **More**）から **Google Trends** を開くと、**Query** と **History** が表示されます。単一語句のスナップショットと比較はデフォルトで **7日間 (`now 7-d`)** で、過去1時間から全期間まで、9つすべての時間範囲をサポートします。**Plugin settings** は既存のインストール済みプラグインページを開きます。チャットでも同じ4つのネイティブツールが使用されます。

クエリフォームは、カンマ区切りの1–5個のキーワードを受け付け、ツールを自動で選択します。複数語句のクエリでは、1つの共有バッチと1回のオンデマンド Actor 実行が使用され、余裕がある場合は較正アンカーが含まれます。現在のアダプターは Classic Explore の5つの比較スロットを使用します; Google の[新しい Explore インターフェースはより多くのグループをサポートしています](https://support.google.com/trends/answer/4359550?hl=en)。選択した5つの語句がこのアダプターのバッチ全体を占めます; その場合、ボリュームを較正できるのは、そのうちの1つが既知の地域アンカーである場合のみです。較正が欠けている場合や弱い場合は null のままになります。ページには実際の Actor ステージと経過時間が表示され、別の dsh パネルへ移動しても下書き、進行中のリクエスト、結果が保持されます。明示的にキャンセルすると現在のリクエストが停止します; ブラウザを閉じる/再読み込みする、またはプラグインをアンロードするとキャンセルされます。

ホストは、最新1,000件の手動およびエージェントの呼び出しを、失敗と保存された結果コピーを含めて `<snapshotDir>/.query-history` の下に保持します。履歴を表示または更新してもクエリは開始されません。確認付きで、個別、選択、またはすべてのレコードを消去します; 統計は保持されたレコードに従いますが、クエリキャッシュ、Apify 実行、請求は別です。Actor コストは、リンクされた実行から返された金額のみを表示します; 欠けている金額は不明のままです。ダッシュボードを開いても Actor は開始されず、バックグラウンドのデータ収集も行われません。

相対的な `snapshotDir` と `chartDir` パスは、`dsh web` が開始されたディレクトリ (cwd) から解決されます; チャートのデフォルトは `<cwd>/.gtfa/charts/` です。

**Test connection** は、ChatGPT、Gemini、天気について、接続性と実際のデータを合わせて検証します（米国、過去24時間）。各キーワードのデータポイント数が表示され、キャンセルをサポートします。Actor モードでは、事前確認後に使用量課金される実行を1回開始し、終了します; チェックは、チャレンジやレート制限で再試行せずに停止します。

## 用語ギャラリー

<table>
  <tr><th align="center">確立した用語</th><th align="center">新しく急上昇している用語</th></tr>
  <tr>
    <td align="center"><img src="docs/assets/traffic-notion-us-7d.svg" alt="notion の米国7日間 searches/day チャート: ピーク 45.9k、最新 30.3k" width="400"><br><sub><b>notion</b> · peak 45.9k · latest 30.3k searches/day</sub></td><td align="center"><img src="docs/assets/traffic-gemini-4-carbon-us-7d.svg" alt="gemini 4 carbon の米国7日間 searches/day チャート: ピーク 18.0k、最新 7.7k" width="400"><br><sub><b>gemini 4 carbon</b> · peak 18.0k · latest 7.7k searches/day</sub></td>
  </tr>
</table>
<p align="center"><sub>その他のチャート: <a href="docs/assets/traffic-midjourney-us-7d.svg">midjourney</a> · <a href="docs/assets/traffic-genie-4-us-7d.svg">genie 4</a> · <a href="docs/assets/traffic-perplexity-us-7d.svg">perplexity</a> · <a href="docs/assets/traffic-pika-h3-us-7d.svg">pika h3</a>。<code>gpts</code> アンカー ≈ 3,500 searches/day で較正した推定値; 米国、過去7日間、ラベルは UTC、2026-11-12 UTC に取得。</sub></p>

## MCP ツール

| ツール | 機能 |
| --- | --- |
| `trends_ask` | 関心度、Popular/Rising クエリ（`rising[].value` は増加率、`>= 5000` は `"Breakout"` 表示で検索量ではない）、上位10件の地域/`regionMoves`（`full: true` で全件）、オプションの判定と diff（デフォルト: `US`、`now 7-d`）。 |
| `trends_snapshot` | 複数ティアの MEKA 自動較正（範囲外の場合は自動で2回目のティア再試行）による較正済み searches/day、アンカー/トラフィック/`calibration` 要約（`points: true` で全点、`svg: true` でインライン SVG）、判定、`chart7d` / `traffic7d`。 |
| `trends_compare` | 1つの共有スケール上での、1–5個の異なるキーワードの相対 0–100 関心度; オプションの `calibrate: true` で複数ティアの `batchVolume` 推定値を添付。 |
| `trends_now` | 国別の Trending Now（順位、成長、カテゴリ、リンク付き）。 |

入力、時間ウィンドウ、デフォルト、エンベロープフィールドは、[リファレンス](docs/reference.md) と [MCP フィールドガイド](docs/mcp-api.md) にあります。

## CLI

| コマンド | 機能 |
| --- | --- |
| `gtfa ask <term>` | 1つの語句（デフォルト `US`、`now 7-d`）。オプションの `--validate`、`--diff`、`--points`、`--full`、バッチ `--from`、`--egress`、リクエストごとの `--timeout MS`、`--pretty` を利用可能。 |
| `gtfa snapshot <term>` | 複数ティアの較正済みトラフィック、関連クエリ、判定、SVG チャートパス（`--svg` インライン、`--points` 全点配列）、`--egress`、リクエストごとの `--timeout MS`。 |
| `gtfa compare <kw> [<kw> ...]` | 1–5個の異なるキーワードの相対関心度（`--query` モードも可）; `batchVolume` 向けのオプションの `--calibrate` と `--egress`。 |
| `gtfa now --geo US` | 国別の Trending Now; `--hours` は Now ウィンドウです; `--egress` をサポート。 |
| `gtfa baselines [--sync]` | アクティブな MEKA 較正ベースラインカタログを確認するか、`meka.im` から最新のカタログを手動で同期します。 |
| `gtfa doctor` | Node、Google Trends への到達可能性、プロキシ、および自動リトライなしの1回の `gpts` US 24h 取得を確認します。`--timeout MS` は各ネットワークチェックを制限します; 到達可能性チェックでチャレンジまたは HTTP 429 が返された場合、ライブ取得はスキップされます。アップストリームから提供された待機時間は `checks[].retryAfterSec` として保持されます。機械向けには `--json`。 |

完全なフラグと例: [リファレンス](docs/reference.md#cli-surface).

`gtfa ask --pretty` は、通常の ask、検証バッチ、diff、エラーについて JSON をインデントしますが、`--json` なしの `ask --validate` は表のままです; `--timeout MS` は呼び出し全体ではなく各 Explore リクエストに適用されるため、遅い VM では最大 60000 まで設定できます。

## 数値の仕組み

`snapshot`、`ask --validate`、`compare --calibrate` は、語句と MEKA 地域アンカーを1つの共有 0–100 スケール上に置き、`traffic = round(score ÷ anchorLevel × dailySearches)` を計算します。これらはアンカーに基づく推定値であり、測定された Google 検索ボリュームではありません。較正が存在しない場合、またはアンカーが信頼性ゲートに失敗した場合、トラフィックは `null` のままです。

すべての提供形態（Library API、CLI、MCP、Apify Actor、dsh）は、同じ **MEKA v1 ベースラインカタログ**（7地域にわたる64個の Google Ads Keyword Planner アンカー、リビジョン `2026-12-08`、初回インストール/初回起動時に一度同期され、`gtfa baselines --sync` または dsh Settings 経由で手動更新）を共有します。`trends_snapshot` がピン留めされたアンカーなしで実行され、1回目が範囲外の場合、自動で2回目の複数ティア MEKA 再試行を行い、救済された場合は `anchor` / `traffic` をアップグレードします。

較正ベースライン（バージョン2ファイルとユーザーが提供したアンカー行を含む）は、**カテゴリ 0 の Web 検索**にのみ適用されます。別のプロパティやカテゴリを使用する CLI フィルターでも相対関心度は返せますが、`traffic` / `traffic7d` オブジェクトは searches/day フィールドが `null` に設定され、説明付きで残ります; バージョン2形式は変更されません。スナップショットの Popular/Rising 行だけがスキーマ互換性のために `estDaily` を保持し、それは常に `null` です: 関連リストはグループ内の相対スコアでありプライマリ語句のスケールを共有しないためです（関連語句の1日あたり検索数推定には `trends_compare(..., calibrate: true)` を使用してください）。`rising[].value` は Google Trends の増加率数値（`>= 5000` は `"Breakout"` 表示）であり検索ボリュームではありません。Ask テーブルには `estDaily` は含まれません。

スナップショットはデフォルトで `now 7-d` です（追加リクエストなしでプライマリ系列を `chart7d` / `traffic7d` に再利用）。プライマリウィンドウが `now 7-d` 以外の場合、プライマリの試行が完了した後に、別の7日間リクエストを逐次試行します。ただしプライマリが `BLOCKED` または `RATE_LIMITED` で終了した場合は除きます; `NETWORK_ERROR` のような他のエラーは、それ自体ではその試行を妨げません。試行がスキップされた場合、空のチャート、null のトラフィック、ベースラインメタデータが警告とともに返されます。呼び出し元のキャンセルや全体の期限はスナップショット全体に伝播し、それらの通常のフォールバックフィールドには変換されません。

| 地域 | デフォルトアンカー | ベースライン (searches/day) | カタログ内のティア |
| --- | --- | ---: | ---: |
| US (`US`) | `sudoku` | **93,000/day**, ±50% | 11 anchors |
| Canada (`CA`) | `sudoku` | **14,000/day**, ±50% | 7 anchors |
| United Kingdom (`GB`) | `solitaire` | **83,000/day**, ±50% | 9 anchors |
| Germany (`DE`) | `Kreuzworträtsel` | **140,000/day**, ±50% | 8 anchors |
| France (`FR`) | `mots fléchés` | **54,000/day**, ±50% | 9 anchors |
| Japan (`JP`) | `タイマー` | **59,000/day**, ±50% | 9 anchors |
| Worldwide (`""`) | `sudoku` | **520,000/day**, ±50% | 11 anchors |

サポートされていない地域とまばらなデータでは、トラフィックは `null` のままです。オーバーライド、バージョン2ベースラインファイル、null トラフィックのルールについては、[地域値、ソース、検証](docs/baselines.md) と [較正とアンカー](docs/reference.md#calibration-and-the-anchor) をご覧ください。

## ドキュメント

[クライアントセットアップ](docs/clients.md) · [リファレンス](docs/reference.md) · [MCP フィールドガイド (中文)](docs/mcp-api.md) · [アーキテクチャ](docs/assets/architecture.svg) · [変更履歴](CHANGELOG.md) · [ベースライン](examples/baselines.json)

## 開発

テストではローカルフィクスチャとモックされたトランスポートを使用します; Google を呼び出すことはありません。

CI、設定のインタラクション、実際のホストベースライン確認については、[自動チェックと dsh 互換性テスト](docs/testing.md) をご覧ください。

```sh
npm install
npm test
npm run typecheck
npm run build
npm run trends -- --help
```

## 移行ガイド & リソース

- [Interactive Demo & Docs](https://meka.im/google-trends-for-agent) — ライブウォークスルー、クライアントセットアップタブ、出口の比較。
- [64 Open Google Ads Calibration Anchors (JSON)](https://meka.im/datasets/google-trends-anchors) — 7地域にわたる監査可能な1日あたり検索ボリュームのベースライン。
- [How to Fix `pytrends` HTTP 429 & Broken Endpoints (2026)](https://meka.im/blog/fix-pytrends-429-too-many-requests-broken-endpoints) — 根本原因の分析、2026年の代替案比較、ステップバイステップの移行。
- [How to Get Real Daily Search Volume from Google Trends (Not 0–100)](https://meka.im/blog/get-real-daily-search-volume-from-google-trends) — アンカー較正の計算、SEO の急上昇クエリワークフロー、`pandas` CSV エクスポート。
- [MEKA Platform](https://meka.im) — AI エージェント向けの構造化 Web データ API、ツール、データセット。

## Star History

<a href="https://www.star-history.com/#meka-im/google-trends-for-agent&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=meka-im/google-trends-for-agent&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=meka-im/google-trends-for-agent&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=meka-im/google-trends-for-agent&type=Date" />
  </picture>
</a>

## ライセンス

MIT. [LICENSE](LICENSE) をご覧ください。

<p align="center">
  <a href="https://meka.im/brand">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://meka.im/brand/meka-lockup-dark.svg?v=c3c">
      <source media="(prefers-color-scheme: light)" srcset="https://meka.im/brand/meka-lockup-light.svg?v=c3c">
      <img src="https://meka.im/brand/meka-lockup-light.svg?v=c3c" alt="MEKA brand guidelines" width="128">
    </picture>
  </a>
</p>
