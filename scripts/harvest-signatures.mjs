// Node 上で PukiWiki に代表的なリクエストを送り、次のファイルを生成する。
//   build/php/sig-*.wasm, build/php/signatures.js  addFunction が使用する関数ラッパー
//   build/opcache.bin                              OPcache のファイルキャッシュ
// Workers は実行時に wasm を生成できないため、ビルド時に用意する。
// 各リクエストの結果を表示するため、簡易的な動作確認も兼ねる。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {PhpRuntime, DOCROOT, OPCACHE_DIR} from '../src/php.js';
import {decodeArchive, encodeArchive} from '../src/archive.js';
import {cgiEnv} from '../src/cgi.js';
import {DATA_DIRS} from '../config/settings.js';

const ADMIN_PASS = 'harvest-pass';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(root, 'build');
const phpDir = path.join(buildDir, 'php');
const read = p => fs.readFileSync(path.join(buildDir, p));
const compile = p => WebAssembly.compile(read(p));

const signatures = new Map();
const php = await PhpRuntime.create({
	PHP: (await import(pathToFileURL(path.join(phpDir, 'php-cgi.mjs')).href)).default,
	phpWasm: await compile('php/php-cgi.wasm'),
	sharedLibs: {
		'mbstring.so': await compile('php/mbstring.so'),
		'libonig.so': await compile('php/libonig.so'),
		'zlib.so': await compile('php/zlib.so'),
		'libz.so': await compile('php/libz.so'),
	},
	sigModules: {},
	phpIni: fs.readFileSync(path.join(root, 'config', 'php.ini'), 'utf8'),
	appBin: read('app.bin'),
	onSignature: (sig, bytes) => signatures.set(sig, bytes),
});

for (const f of decodeArchive(read('seed.bin'))) {
	const full = `${DOCROOT}/${f.p}`;
	php.FS.mkdirTree(full.slice(0, full.lastIndexOf('/')));
	php.FS.writeFile(full, f.data);
}
for (const dir of DATA_DIRS) php.FS.mkdirTree(`${DOCROOT}/${dir}`);

const cookies = new Map();

/** リクエストを送って結果を1行で表示し、本文を返す。エラーがあれば終了コードを1にする。 */
async function request(method, target, form) {
	const url = new URL(target, 'https://wiki.example.com/');
	const headers = new Headers({'user-agent': 'Mozilla/5.0 harvest'});
	if (cookies.size) headers.set('cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '));

	let body = new Uint8Array(0);
	if (form instanceof URLSearchParams) {
		headers.set('content-type', 'application/x-www-form-urlencoded');
		body = new TextEncoder().encode(form.toString());
	} else if (form instanceof FormData) {
		const encoded = new Request(url, {method, body: form});
		headers.set('content-type', encoded.headers.get('content-type'));
		body = new Uint8Array(await encoded.arrayBuffer());
	}

	const started = performance.now();
	const req = new Request(url, {method, headers, body: method === 'POST' ? body : undefined});
	const res = await php.run(cgiEnv(req, url, body, {PUKIWIKI_ADMINPASS: ADMIN_PASS}), body);
	const elapsed = (performance.now() - started).toFixed(1).padStart(7);

	for (const c of res.headers.getSetCookie()) {
		const [pair] = c.split(';');
		const eq = pair.indexOf('=');
		cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
	}

	const text = new TextDecoder().decode(res.body);
	const title = text.match(/<title>([^<]*)/)?.[1] ?? '';
	console.log(`${res.status} ${elapsed}ms ${method} ${target} ${title}`);
	if (res.status >= 500 || /Fatal error|Runtime error/.test(text)) {
		console.log(text.slice(0, 2000));
		process.exitCode = 1;
	}
	return text;
}

const get = target => request('GET', target);
const post = (form, target = '/') => request('POST', target, form);
const hidden = (html, name) => html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1] ?? '';

// 閲覧
await get('/');
await get('/');

await get('/?cmd=list');
await get('/?RecentChanges');
await get('/?cmd=search&word=PukiWiki');

// 編集、コメント、添付
const edit = await get('/?cmd=edit&page=Test');
await post(new URLSearchParams({
	cmd: 'edit', page: 'Test', digest: hidden(edit, 'digest'), write: '1', original: '',
	msg: '* テストページ\n動作確認 &ref(Test/test.png);\n#comment\n',
}));
const page = await get('/?Test');
await post(new URLSearchParams({
	plugin: 'comment', refer: 'Test', comment_no: '0', nodate: '0', name: 'test', msg: 'こんにちは', digest: hidden(page, 'digest'),
}));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const upload = new FormData();
upload.append('plugin', 'attach');
upload.append('pcmd', 'post');
upload.append('refer', 'Test');
upload.append('max_file_size', '1048576');
upload.append('pass', ADMIN_PASS);
upload.append('attach_file', new Blob([png], {type: 'image/png'}), 'test.png');
await post(upload);
await get('/?Test');
await get('/?plugin=attach&pcmd=list&refer=Test');
await get('/?plugin=attach&pcmd=info&refer=Test&file=test.png');
await get('/?plugin=ref&page=Test&src=test.png');

// その他のプラグイン、エラー画面
await get('/?cmd=backup&page=Test');
await get('/?cmd=diff&page=Test');
await get('/?cmd=rss');
await get('/?cmd=md5');
await get('/?plugin=newpage');
await get('/?cmd=freeze&page=FrontPage');
await post(new URLSearchParams({cmd: 'freeze', page: 'FrontPage', pass: 'wrong'}));
await get('/?plugin=rename&refer=FrontPage');
await get('/?cmd=unknownplugin');
await get('/?' + encodeURIComponent('存在しないページ'));

console.log(`requests: ${php.requests}, signatures: ${[...signatures.keys()].join(' ') || '(none)'}`);

// 全 PHP ファイルをコンパイルし、ファイルキャッシュを保存する。
// wasm、php.ini、パスが同じであれば Workers でもそのまま利用できる。
const compiler = `${DOCROOT}/__opcache_compile.php`;
php.FS.writeFile(compiler, `<?php
$n = 0;
foreach (new RecursiveIteratorIterator(new RecursiveDirectoryIterator('${DOCROOT}', FilesystemIterator::SKIP_DOTS)) as $f) {
	if ($f->getExtension() === 'php' && $f->getPathname() !== __FILE__ && $f->getFilename() !== 'mbstring.php' && opcache_compile_file($f->getPathname())) $n++;
}
echo $n;
`);
const compiled = await php.run({
	REQUEST_METHOD: 'GET', REDIRECT_STATUS: '200', SCRIPT_FILENAME: compiler, SCRIPT_NAME: '/__opcache_compile.php',
	REQUEST_URI: '/__opcache_compile.php', QUERY_STRING: '', SERVER_NAME: 'localhost', SERVER_PORT: '80',
}, new Uint8Array(0));
const opcache = php.listFiles(OPCACHE_DIR).filter(f => !f.p.includes('__opcache_compile'));
fs.writeFileSync(path.join(buildDir, 'opcache.bin'), encodeArchive(opcache));
const opcacheSize = opcache.reduce((n, f) => n + f.data.byteLength, 0);
console.log(`opcache: ${new TextDecoder().decode(compiled.body)} scripts compiled, ${opcache.length} cache files, ${(opcacheSize / 1024 / 1024).toFixed(2)} MiB`);

// 関数ラッパーの wasm と、それを読み込む signatures.js を出力する
const imports = [];
const entries = [];
[...signatures].forEach(([sig, bytes], i) => {
	fs.writeFileSync(path.join(phpDir, `sig-${i}.wasm`), bytes);
	imports.push(`import s${i} from './sig-${i}.wasm';`);
	entries.push(`\t${JSON.stringify(sig)}: s${i},`);
});
fs.writeFileSync(path.join(phpDir, 'signatures.js'), [
	'// scripts/harvest-signatures.mjs が生成',
	...imports,
	`export default {\n${entries.join('\n')}\n};\n`,
].join('\n'));
