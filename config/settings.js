// ビルドと Worker で共通に使用する設定

// 使用する PHP のバージョン（php-cgi-wasm が提供するもの）
export const PHP_VERSION = '8.5';

// PukiWiki のデータディレクトリ。R2 と同期し、ビルド時は初期データとして seed.bin に入れる。
export const DATA_DIRS = ['wiki', 'backup', 'diff', 'cache', 'counter', 'attach'];

// クエリを指定しない場合に表示するページ（pukiwiki.ini.php の $defaultpage と一致させる）
export const DEFAULT_PAGE = 'FrontPage';

// 閲覧時に R2 の更新を確認する間隔（ミリ秒）
export const REFRESH_INTERVAL = 1500;

// isolate 内の描画キャッシュの件数と、キャッシュする本文の最大サイズ（バイト）
export const RENDER_CACHE_ENTRIES = 200;
export const RENDER_CACHE_MAX_BODY = 512 * 1024;

// データセンター共有のキャッシュの保持期間（秒）
export const EDGE_CACHE_TTL = 7 * 24 * 3600;

// ログインセッションの有効期間（ミリ秒、config/php.ini の session.gc_maxlifetime と一致させる）
export const SESSION_MAX_AGE = 24 * 3600 * 1000;

// ページの表示のキャッシュの保持期間（秒）。ほかのページを編集しても無効にならないため、
// 関連ページや経過時間の表示など、ほかのページや時刻に依存する部分はこの期間まで古いままになる。
export const PAGE_CACHE_TTL = 10 * 60;

// 添付画像（?plugin=ref）を PHP を通さずに R2 から直接返す。
// PukiWiki の閲覧制限（$read_auth）を使用する場合は、制限を回避できてしまうため false にする。
export const DIRECT_ATTACH = true;
