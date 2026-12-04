# PukiWiki on Cloudflare Workers
PukiWiki 1.5.4を Cloudflare Workers 上で動作させるためのリポジトリ。

PHP には [php-cgi-wasm](https://www.npmjs.com/package/php-cgi-wasm)（PHP 8.5、WebAssembly）を使用し、データは R2 に保存する。

## 構成
```
pukiwiki/ - PukiWiki 本体
config/
  settings.js - PHP のバージョン、キャッシュ、R2 の確認間隔など、ビルドと Worker で共通の設定
  php.ini - PHP の設定
  pukiwiki.override.php - ビルド時に pukiwiki.ini.php の末尾へ追加する PukiWiki の設定
  robots.txt - 閲覧以外の画面の巡回をクローラーに断る robots.txt
src/
  index.js - リクエストの直列化、添付画像の配信、競合時の再実行を担う Worker のエントリ
  cache.js - メモリと Cache API による描画結果のキャッシュ
  php.js - isolate ごとに1つのインスタンスを再利用する php-cgi（wasm）のラッパー
  state.js - wiki/、backup/、attach/ などのデータと R2 の同期
  session.js - ログインセッションの R2 への保存
  cgi.js - Request からの CGI 環境変数の生成
  archive.js - ビルド成果物と R2 の pack で共通のアーカイブ形式
scripts/
  build.mjs - glue へのパッチ適用、PukiWiki の梱包、静的ファイルの配置による build/ の生成
  harvest-signatures.mjs - Node 上で PukiWiki を実行して行う、関数ラッパーの wasm と OPcache の事前生成
  deploy.mjs - SITE_DOMAIN をカスタムドメインに指定した wrangler deploy の実行
```

### R2 のレイアウト
| キー | 内容 |
| --- | --- |
| `manifest.json` | シャードのキー、遅延ファイルの一覧（パス、日時、サイズ）、描画キャッシュの区別に使用するページごとの版を持ち、etag による楽観ロックで書き込みのコミット点となる。 |
| `pack/<n>-<uuid>.bin.gz` | wiki/、diff/、cache/、counter/、attach/*.log をパスのハッシュで16個に分割したもので、書き込み時は変更のあったシャードのみ作り直す。 |
| `files/backup/…`、`files/attach/…` | バックアップと添付ファイルの本体で、必要なリクエストでのみ読み込む（未読み込みでも filesize() などは manifest のサイズを返す）。 |
| `sessions/sess_…` | ログインセッション。 |

### 高速化
- PHP インスタンスと展開済みのファイルを isolate 内で再利用し、R2 へは manifest の etag を条件付き GET で確認するのみとし、閲覧時の確認は1.5秒に1回までに抑える。
- OPcache のファイルキャッシュをビルド時に生成して同梱し、コールドスタート時も PHP のコンパイルを省略する。
- 未ログインの GET リクエストは、isolate 内のメモリとデータセンター共有の Cache API の2段階で描画結果をキャッシュし、PHP の実行前に確認する。
- ページの表示のキャッシュはページ自身の版で区別してほかのページの編集では無効にせず、メニューバーのみ最新のものに差し替えて返す。
- ほかのページの内容を表示するプラグイン（`#ls`、`#include`、`#recent` など）を含むページと、一覧や検索などの画面は、データ全体の版でキャッシュを区別する。
- 関連ページや経過時間の表示など、ほかのページや時刻に依存する部分は、`PAGE_CACHE_TTL`（既定は10分）まで古いまま表示される場合がある。
- isolate の起動時に PHP を立ち上げて代表的なページを描画し、wasm の遅延コンパイルを済ませる（起動時の処理は約 230 ms で、Workers の起動時間の上限に注意する）。
- skin/ と image/ の静的ファイルは、Static Assets から直接返す。
- 添付画像（`?plugin=ref`）は PHP を通さずに R2 から直接返し、閲覧制限（`$read_auth`）を使用する場合は `config/settings.js` の `DIRECT_ATTACH` を false にする。
- `robots.txt` で、PHP の実行が必要な閲覧以外の画面（`cmd=`、`plugin=`）の巡回をクローラーに断る。

### Workers 向けの対応
Workers は実行時の wasm コンパイルを禁止しているため、`scripts/build.mjs` で php-cgi の glue にパッチを適用している。

- `dlopen` する共有ライブラリ（mbstring、oniguruma、zlib）には、wrangler でコンパイル済みの `WebAssembly.Module` を渡す。
- Workers では CPU 実行中に時計が進まず `uniqid()` などが待ち続けるため、glue の時計関数（`_emscripten_get_now`、`_emscripten_date_now`）を読み出すたびにわずかに進める。
- `addFunction` が生成する関数ラッパーの wasm はビルド時に事前生成し、未知のシグネチャがログに `関数シグネチャ "…" が事前生成されていません` と出力された場合は、`scripts/harvest-signatures.mjs` に該当する操作を追加して再ビルドする。
- 未ログインの閲覧で PukiWiki が作成する空のセッションは、Worker 側で破棄して Cookie を応答から除き、PukiWiki 本体には変更を加えない。
- PukiWiki の設定は、ビルド時に `config/pukiwiki.override.php` を `pukiwiki.ini.php` の末尾へ追加して上書きし、PukiWiki 本体には変更を加えない。

## 開発
```sh
npm install
npm run dev
```

## デプロイ
```sh
npx wrangler r2 bucket create pukiwiki
npx wrangler r2 bucket lifecycle add pukiwiki expire-sessions sessions/ --expire-days 2
npm run deploy
```

カスタムドメインは、`.env`（`.env.example` を参照）または Cloudflare の Build variables に `SITE_DOMAIN` として設定する。

管理者パスワードは、手元では `.env` に、本番では Cloudflare の Worker の Variables and Secrets に `PUKIWIKI_ADMINPASS` として設定する。

### Cloudflare の Git 連携
| 項目 | 設定値 |
| --- | --- |
| ビルドコマンド | `npm run build` |
| デプロイコマンド | `npx wrangler deploy`（`SITE_DOMAIN` を使用する場合は `node scripts/deploy.mjs`） |
| プレビュービルド | 無効（プレビュー版も本番と同じ R2 バケットを使用するため） |

## 制限
- PHP インスタンスが1つであるため、isolate 内のリクエストは直列に処理する。
- 閲覧時の R2 の確認を間引いているため、他の isolate での更新は最大1.5秒遅れて反映される場合がある。

## ライセンス
- GPL v2
