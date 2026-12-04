// build/ を生成する
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {encodeArchive} from '../src/archive.js';
import {PHP_VERSION, DATA_DIRS} from '../config/settings.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'build'); // build/ - app.bin（PukiWiki のコード）と seed.bin（R2 が空のときに使用する初期データ）の出力先
const phpOut = path.join(out, 'php'); // build/php/ - php-cgi-wasm の glue（パッチ適用済み）、wasm、共有ライブラリの出力先
const publicOut = path.join(out, 'public'); // build/public/ - Static Assets として配信するファイルの出力先
const wikiSrc = path.join(root, 'pukiwiki'); // PukiWiki 本体
const overrideSrc = path.join(root, 'config', 'pukiwiki.override.php'); // pukiwiki.ini.php の末尾に追加する設定

const STATIC_EXT = new Set(['.css', '.js', '.png', '.gif', '.jpg', '.jpeg', '.ico', '.svg', '.webp']);
const IGNORE = new Set(['.htaccess', 'index.html', '.gitkeep']);

const pkgDir = name => path.join(root, 'node_modules', name);

fs.rmSync(out, {recursive: true, force: true});
fs.mkdirSync(phpOut, {recursive: true});

// --- php-cgi-wasm ----------------------------------------------------------
/** glue の該当箇所を置換する。見つからない場合は php-cgi-wasm の更新を疑い、ビルドを中止する。 */
function patch(source, label, from, to) {
	if (!source.includes(from)) throw new Error(`php-cgi-wasm の glue が想定と異なります（${label}）`);
	return source.replace(from, to);
}

const cgiDir = pkgDir('php-cgi-wasm');
let glue = fs.readFileSync(path.join(cgiDir, `php${PHP_VERSION}-cgi-worker.mjs`), 'utf8');
const wasmName = glue.match(/new URL\("([0-9a-f]{40}\.wasm)"/)[1];

// Workers は実行時の wasm コンパイルを禁止している。
// dlopen する共有ライブラリには、wrangler がコンパイルした Module.wasmModules を使用する。
glue = patch(glue, 'getExports',
	'function getExports(){var preloaded=preloadedWasm[libName];',
	`function getExports(){
		var compiled = Module.wasmModules && Module.wasmModules[PATH.basename(libName)];
		if (compiled) return loadWebAssemblyModule(compiled, flags, libName, localScope, handle);
		var preloaded=preloadedWasm[libName];`);

// addFunction はシグネチャごとに小さな wasm を実行時に生成する。
// harvest-signatures.mjs で事前生成した Module.sigModules を使用する。
glue = patch(glue, 'convertJsFunctionToWasm',
	'var module=new WebAssembly.Module(bytes);',
	`var module = Module.sigModules && Module.sigModules[sig];
	if (!module) {
		if (Module.onSignature) Module.onSignature(sig, bytes);
		module = new WebAssembly.Module(bytes);
	}`);

// Workers では CPU 実行中に時計が進まず、uniqid() などが時計の変化を待ち続ける。
// 時計を読むたびにわずかに進める。
for (const [name, source] of [['_emscripten_get_now', 'performance.now()'], ['_emscripten_date_now', 'Date.now()']]) {
	glue = patch(glue, name,
		`var ${name}=()=>${source};`,
		`var ${name} = (() => {
			var last = 0;
			return () => {
				var now = ${source};
				last = now > last ? now : last + 0.01;
				return last;
			};
		})();`);
}

fs.writeFileSync(path.join(phpOut, 'php-cgi.mjs'), glue);
fs.copyFileSync(path.join(cgiDir, wasmName), path.join(phpOut, 'php-cgi.wasm'));

const sharedLibs = [
	['php-wasm-mbstring', `php${PHP_VERSION}-mbstring.so`, 'mbstring.so'],
	['php-wasm-mbstring', 'libonig.so', 'libonig.so'],
	['php-wasm-zlib', `php${PHP_VERSION}-zlib.so`, 'zlib.so'],
	['php-wasm-zlib', 'libz.so', 'libz.so'],
];
for (const [pkg, from, to] of sharedLibs) {
	fs.copyFileSync(path.join(pkgDir(pkg), from), path.join(phpOut, to));
}

// --- PukiWiki --------------------------------------------------------------
const app = [];
const seed = [];

function walk(dir) {
	for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			walk(full);
			continue;
		}
		if (IGNORE.has(entry.name)) continue;

		const rel = path.relative(wikiSrc, full).split(path.sep).join('/');
		const isData = DATA_DIRS.includes(rel.split('/')[0]);
		let data = fs.readFileSync(full);
		if (rel === 'pukiwiki.ini.php') {
			const override = fs.readFileSync(overrideSrc, 'utf8').replace(/^<\?php/, '');
			data = Buffer.concat([data, Buffer.from(`\n${override}`)]);
		}
		const file = {p: rel, t: Math.floor(fs.statSync(full).mtimeMs), data};
		(isData ? seed : app).push(file);

		if (!isData && STATIC_EXT.has(path.extname(entry.name).toLowerCase())) {
			const dest = path.join(publicOut, rel);
			fs.mkdirSync(path.dirname(dest), {recursive: true});
			fs.copyFileSync(full, dest);
		}
	}
}
walk(wikiSrc);

// ファイル名に版を含まないため、ブラウザのキャッシュ期間は1日とする
fs.writeFileSync(path.join(publicOut, '_headers'), [
	'/skin/*', '  Cache-Control: public, max-age=86400',
	'/image/*', '  Cache-Control: public, max-age=86400',
	'',
].join('\n'));

// クローラーに、PHP の実行が必要な閲覧以外の画面を巡回させない
fs.copyFileSync(path.join(root, 'config', 'robots.txt'), path.join(publicOut, 'robots.txt'));

// 初期ページの更新日時はデプロイ時刻とする
const now = Date.now();
for (const f of seed) f.t = now;

fs.writeFileSync(path.join(out, 'app.bin'), encodeArchive(app));
fs.writeFileSync(path.join(out, 'seed.bin'), encodeArchive(seed));

const size = p => (fs.statSync(path.join(out, p)).size / 1024 / 1024).toFixed(2) + ' MiB';
console.log(`php ${PHP_VERSION}: ${size('php/php-cgi.wasm')} (glue ${size('php/php-cgi.mjs')})`);
console.log(`app.bin: ${app.length} files, ${size('app.bin')}`);
console.log(`seed.bin: ${seed.length} files, ${size('seed.bin')}`);
