import {PhpRuntime, DOCROOT} from './php.js';
import {WikiState, MANIFEST_KEY} from './state.js';
import {cgiEnv} from './cgi.js';
import {SessionStore} from './session.js';
import assets from './assets.js';
import seedBin from '../build/seed.bin';
import {decodeArchive} from './archive.js';
import {cacheTarget, lookup, store, encodePage} from './cache.js';
import {DEFAULT_PAGE, REFRESH_INTERVAL, RENDER_CACHE_MAX_BODY, DIRECT_ATTACH} from '../config/settings.js';

const MAX_ATTEMPTS = 3;
// 描画キャッシュのキーに使用する、携帯向けプロファイルの UA 判定（pukiwiki.ini.php の $agents の概略）
const KEITAI_UA = /\b(?:Windows CE|NetFront|CNF|AveFront|AVE-Front|UP\.Browser|DoCoMo|J-PHONE|Vodafone|SoftBank|KDDI|DDIPOCKET|WILLCOM|PDXGW|ASTEL|L-mode)\b/i;

let ready = null; // Promise<{php, state, sessions}>
let queue = Promise.resolve();

// PHP インスタンスが1つであるため、isolate 内のリクエストは直列に処理する
function exclusive(fn) {
	const run = queue.then(fn, fn);
	queue = run.catch(() => {});
	return run;
}

function boot() {
	ready ??= PhpRuntime.create({
		...assets,
		onSignature: sig => console.error(`関数シグネチャ "${sig}" が事前生成されていません。scripts/harvest-signatures.mjs に該当する操作を追加してください`),
	}).then(async php => {
		await warmUp(php);
		return {php, state: new WikiState(php), sessions: new SessionStore(php)};
	});
	ready.catch(() => { ready = null; });
	return ready;
}

// 初期データでページを描画し、wasm の遅延コンパイルと OPcache の読み込みを済ませる
// 書き込んだデータは、最初の refresh で R2 の内容に置き換わる
async function warmUp(php) {
	for (const f of decodeArchive(seedBin)) {
		const p = `${DOCROOT}/${f.p}`;
		php.FS.mkdirTree(p.slice(0, p.lastIndexOf('/')));
		php.FS.writeFile(p, f.data);
	}
	// ページ表示、一覧、検索、最終更新、編集画面を一通り実行する
	for (const query of ['', 'FormattingRules', 'cmd=list', 'cmd=search&word=Wiki', 'RecentChanges', 'cmd=edit&page=SandBox']) {
		await php.run({
			REQUEST_METHOD: 'GET', REDIRECT_STATUS: '200', DOCUMENT_ROOT: DOCROOT,
			SCRIPT_FILENAME: `${DOCROOT}/index.php`, SCRIPT_NAME: '/index.php',
			REQUEST_URI: query ? `/?${query}` : '/', QUERY_STRING: query,
			SERVER_NAME: 'localhost', SERVER_PORT: '443', HTTPS: 'on',
		}, new Uint8Array(0));
	}
}

// isolate の起動時（グローバルスコープ）に PHP を起動する
// 起動時の CPU 時間は、リクエストの CPU 制限（Free プランは 10 ms）とは別に計上される
await boot().catch(e => console.error('PHP の起動に失敗しました', e));

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (url.pathname !== '/' && url.pathname !== '/index.php') {
			// skin/ と image/ は Static Assets が先に返すため、それ以外のパスは存在しない
			return new Response('Not Found', {status: 404});
		}
		if (!['GET', 'HEAD', 'POST'].includes(request.method)) {
			return new Response('Method Not Allowed', {status: 405, headers: {Allow: 'GET, HEAD, POST'}});
		}
		const started = Date.now();
		const isWrite = request.method === 'POST';

		if (!isWrite && DIRECT_ATTACH) {
			const attachment = await serveAttachment(request, url, env.WIKI);
			if (attachment) return withTiming(attachment, started);
		}

		const cookie = request.headers.get('cookie') ?? '';
		// ログイン中の表示は、他の isolate でのログアウトなどを反映するためキャッシュしない
		const cacheable = !isWrite && !/(?:^|;\s*)PHPSESSID=/.test(cookie);
		const keitai = KEITAI_UA.test(request.headers.get('user-agent') ?? '');
		const variant = `${url.href}\n${cookie}\n${keitai ? 'k' : 'd'}`;

		// 未ログインの閲覧では、PHP を実行する前にキャッシュを確認する
		if (cacheable) {
			const meta = await currentMeta(env.WIKI);
			const hit = meta.etag && await lookup(cacheTarget(meta, url, variant, keitai), url, meta.etag);
			if (hit) return withTiming(buildResponse(request, hit, 'cache'), started);
		}

		const body = isWrite ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0);
		const form = isWrite ? await parseForm(request.headers.get('content-type'), body) : new URLSearchParams();

		const {php, state, sessions} = await boot();
		const response = await exclusive(() => handle({request, url, body, form, env, ctx, php, state, sessions, isWrite, cookie, cacheable, variant, keitai}));
		return withTiming(response, started);
	},
};

// R2 から直接返す添付画像の拡張子と Content-Type（SVG などスクリプトを含められる形式は PHP に任せる）
const IMAGE_TYPES = {png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp'};

/** ?plugin=ref&page=…&src=… の添付画像を、PHP を通さずに R2 から返す。対象外の場合は null を返す。 */
async function serveAttachment(request, url, bucket) {
	const params = url.searchParams;
	if (params.get('plugin') !== 'ref' || [...params.keys()].sort().join(',') !== 'page,plugin,src') return null;
	const page = params.get('page');
	const file = params.get('src');
	const type = IMAGE_TYPES[file.slice(file.lastIndexOf('.') + 1).toLowerCase()];
	if (!page || !type) return null;

	const ifNoneMatch = request.headers.get('if-none-match');
	const obj = await bucket.get(`files/attach/${encodePage(page)}_${encodePage(file)}`,
		ifNoneMatch ? {onlyIf: {etagDoesNotMatch: ifNoneMatch.replace(/^W\//, '').replace(/"/g, '')}} : undefined);
	if (!obj) return null;

	const headers = new Headers({
		'Content-Type': type,
		'Cache-Control': 'public, max-age=3600',
		'ETag': obj.httpEtag,
		'X-Content-Type-Options': 'nosniff',
		'X-Wiki-Render': 'attachment',
	});
	if (!('body' in obj)) return new Response(null, {status: 304, headers});
	return new Response(request.method === 'HEAD' ? null : obj.body, {headers});
}

function withTiming(response, started) {
	response.headers.set('Server-Timing', `total;dur=${Date.now() - started}`);
	return response;
}

// manifest の版（etag とページごとの版）。データを展開せずにキャッシュを引けるよう、別に保持する。
let meta = {etag: null, pages: null, pageSet: null};
let metaCheckedAt = 0;

async function currentMeta(bucket) {
	if (Date.now() - metaCheckedAt < REFRESH_INTERVAL) return meta;
	const obj = meta.etag
		? await bucket.get(MANIFEST_KEY, {onlyIf: {etagDoesNotMatch: meta.etag}})
		: await bucket.get(MANIFEST_KEY);
	if (!obj) {
		rememberMeta({etag: null, pages: null, pageSet: null});
	} else if ('body' in obj) {
		const manifest = await obj.json();
		rememberMeta({etag: obj.etag, pages: manifest.pages ?? null, pageSet: manifest.pageSet ?? null});
	} else {
		metaCheckedAt = Date.now();
	}
	return meta;
}

function rememberMeta(next) {
	meta = next;
	metaCheckedAt = Date.now();
}

const stateMeta = state => ({etag: state.etag, pages: state.pages, pageSet: state.pageSet});

async function handle({request, url, body, form, env, ctx, php, state, sessions, isWrite, cookie, cacheable, variant, keitai}) {
	const bucket = env.WIKI;

	for (let attempt = 1; ; attempt++) {
		await state.refresh(bucket, isWrite);

		const current = stateMeta(state);
		const target = cacheTarget(current, url, variant, keitai);
		if (cacheable) {
			const hit = await lookup(target, url, current.etag, {memoryOnly: true});
			if (hit) return buildResponse(request, hit, 'cache');
		}

		await Promise.all([
			state.ensure(bucket, lazyMatcher(url, form, isWrite, state)),
			sessions.load(bucket, cookie),
		]);

		const result = await runPhp(php, bucket, cgiEnv(request, url, body, env), body);
		if (result.exitCode !== 0) console.error('php-cgi exit code', result.exitCode);
		sessions.discardEmpty(result.headers);
		await sessions.save(bucket);

		let changes;
		try {
			changes = state.diff();
			if (!isWrite && hasChanges(changes)) {
				console.log('GET で更新されたファイル', changes.changed, changes.removed);
			}
			const committed = await state.commit(bucket, changes);
			if (!committed) {
				// 他の isolate が先に更新していた場合、書き込みリクエストは最新の状態で再実行する。
				// PukiWiki 側の更新衝突チェックも、最新の状態に対して行われる。
				if (isWrite && attempt < MAX_ATTEMPTS) continue;
				console.warn('commit conflict; changes dropped', changes.changed, changes.removed);
			}
		} catch (e) {
			console.error('commit failed', e);
			state.etag = null;
			return new Response('Failed to save data', {status: 500});
		}

		const entry = {status: result.status, headers: [...result.headers], body: result.body};
		if (cacheable && !hasChanges(changes) && isCacheableResult(result)) {
			store(target, url, current.etag, entry, ctx, {edge: state.hasManifest});
		}
		if (state.hasManifest) rememberMeta(stateMeta(state));
		if (isWrite && hasChanges(changes) && state.hasManifest) {
			// 更新後の最初の閲覧に備え、よく閲覧されるページを先に描画してキャッシュする
			const targets = [new URL('/', url), new URL('/?RecentChanges', url)];
			const location = result.headers.get('location');
			if (location) targets.push(new URL(location, url));
			ctx.waitUntil(exclusive(() => prerender({targets, env, php, state, sessions})).catch(e => console.warn('prerender failed', e)));
		}
		return buildResponse(request, entry, 'php');
	}
}

async function prerender({targets, env, php, state, sessions}) {
	const bucket = env.WIKI;
	const seen = new Set();
	for (const target of targets) {
		if (target.pathname !== '/' || seen.has(target.href)) continue;
		seen.add(target.href);
		await state.refresh(bucket);
		const current = stateMeta(state);
		const cache = cacheTarget(current, target, `${target.href}\n\nd`, false); // 未ログイン（Cookie なし）かつ通常の UA 向け
		if (await lookup(cache, target, current.etag, {memoryOnly: true})) continue;

		const request = new Request(target, {headers: {'user-agent': 'Mozilla/5.0 (prerender)'}});
		await state.ensure(bucket, lazyMatcher(target, new URLSearchParams(), false, state));
		const result = await runPhp(php, bucket, cgiEnv(request, target, new Uint8Array(0), env), new Uint8Array(0));
		sessions.discardEmpty(result.headers);
		const changes = state.diff();
		if (hasChanges(changes)) {
			// キャッシュの再生成などで書き込みが発生した場合は保存のみ行い、描画結果は使用しない
			await state.commit(bucket, changes);
			continue;
		}
		if (!isCacheableResult(result)) continue;
		const entry = {status: result.status, headers: [...result.headers], body: result.body};
		await store(cache, target, current.etag, entry);
	}
}

const CONVERT_TIME = /(HTML convert time: )[0-9.]+( sec\.)/;

/**
 * PHP を実行し、ページに表示する描画時間（HTML convert time）を実際の値に置き換える。
 * Workers では CPU の実行中に時計が進まず、I/O のたびに最後の I/O の時刻まで進むため、
 * 実行後に R2 へ軽い問い合わせを行ってから経過時間を計る。
 */
async function runPhp(php, bucket, env, body) {
	const started = Date.now();
	const result = await php.run(env, body);
	const type = result.headers.get('content-type');
	if (type && !type.startsWith('text/html')) return result;

	const html = new TextDecoder().decode(result.body);
	if (!CONVERT_TIME.test(html)) return result;
	await bucket.head(MANIFEST_KEY);
	const elapsed = ((Date.now() - started) / 1000).toFixed(3);
	result.body = new TextEncoder().encode(html.replace(CONVERT_TIME, `$1${elapsed}$2`));
	return result;
}

const hasChanges = changes => changes.changed.length > 0 || changes.removed.length > 0;

const isCacheableResult = result => result.status === 200
	&& !result.headers.has('set-cookie') && result.body.byteLength <= RENDER_CACHE_MAX_BODY;

function buildResponse(request, entry, source) {
	const headers = new Headers(entry.headers);
	headers.set('X-Wiki-Render', source);
	if (!headers.has('content-type')) headers.set('Content-Type', 'text/html; charset=UTF-8');
	return new Response(request.method === 'HEAD' ? null : entry.body, {status: entry.status, headers});
}

async function parseForm(contentType, body) {
	const params = new URLSearchParams();
	if (!contentType || !body.byteLength) return params;
	try {
		if (contentType.startsWith('application/x-www-form-urlencoded')) {
			return new URLSearchParams(new TextDecoder().decode(body));
		}
		if (contentType.startsWith('multipart/form-data')) {
			const data = await new Request('http://localhost/', {method: 'POST', headers: {'content-type': contentType}, body}).formData();
			for (const [name, value] of data) if (typeof value === 'string') params.append(name, value);
		}
	} catch {
		// 解析できない場合は先読みを行わない
	}
	return params;
}

/** このリクエストで中身が必要になる遅延ファイル（添付ファイル、バックアップ）を選択する関数を返す */
function lazyMatcher(url, form, isWrite, state) {
	const param = name => form.get(name) ?? url.searchParams.get(name);
	const cmd = param('cmd');
	const plugin = param('plugin');

	if (plugin === 'rename' && isWrite) return () => true;

	const pages = new Set();
	for (const name of ['page', 'refer']) {
		const value = param(name);
		if (value) pages.add(value);
	}
	const query = url.search.slice(1);
	if (query && !query.includes('=')) pages.add(decodeURIComponent(query.replace(/\+/g, ' ')));
	if (!query && !isWrite) pages.add(DEFAULT_PAGE);

	// 表示するページが &ref(他のページ / ファイル); で参照している添付ファイルも読み込む
	for (const page of [...pages]) {
		let source;
		try {
			source = state.FS.readFile(`${DOCROOT}/wiki/${encodePage(page)}.txt`, {encoding: 'utf8'});
		} catch {
			continue;
		}
		for (const m of source.matchAll(/ref\(([^,)]+)/g)) {
			const slash = m[1].lastIndexOf('/');
			if (slash > 0 && !m[1].includes('://')) pages.add(m[1].slice(0, slash).replace(/^\[\[|\]\]$/g, ''));
		}
	}

	const prefixes = [];
	const needBackup = isWrite || cmd === 'backup' || cmd === 'diff';
	for (const page of pages) {
		const hex = encodePage(page);
		prefixes.push(`attach/${hex}_`);
		if (needBackup) prefixes.push(`backup/${hex}.`);
	}
	return p => prefixes.some(prefix => p.startsWith(prefix));
}
