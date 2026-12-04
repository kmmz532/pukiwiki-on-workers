// 未ログインの閲覧の描画結果を、isolate 内のメモリとデータセンター共有の Cache API の2段でキャッシュする。
//
// キャッシュの区別
//   ページの表示  ページ自身（本文と添付ファイル）の版と、ページの一覧の版で区別する。ほかのページを編集しても
//                 無効にならず、メニューバーはデータ全体の最新の版で描画したものに差し替えて返す。
//                 関連ページや経過時間など、ほかのページや時刻に依存する部分は PAGE_CACHE_TTL まで古いままになる。
//   それ以外      manifest の etag（データ全体の版）で区別する。
import {DEFAULT_PAGE, RENDER_CACHE_ENTRIES, EDGE_CACHE_TTL, PAGE_CACHE_TTL} from '../config/settings.js';

const MENUBAR_START = '<div id="menubar">';

const memory = new Map();   // キー -> {status, headers, body, at}
const menubars = new Map(); // manifest の etag -> メニューバーの HTML

// PukiWiki のファイル名のエンコード（strtoupper(bin2hex($page))）
export const encodePage = page => [...new TextEncoder().encode(page)].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();

/** ページを表示するリクエストであれば、そのページ名を返す */
function viewedPage(url) {
	const query = url.search.slice(1);
	if (!query) return DEFAULT_PAGE;
	if (!query.includes('=')) return decodeURIComponent(query.replace(/\+/g, ' '));
	const params = [...url.searchParams.keys()].sort().join(',');
	if (params === 'cmd,page' && url.searchParams.get('cmd') === 'read') return url.searchParams.get('page');
	return null;
}

/**
 * キャッシュのキーを決める。
 * @param {{etag: string, pages: object|null, pageSet: string|null}} meta manifest の版
 * @param {string} variant 描画の種類を区別する文字列（URL、Cookie、UA の種類）
 * @param {boolean} keitai 携帯向けの表示かどうか（スキンが異なるため、ページごとのキャッシュは使用しない）
 */
export function cacheTarget(meta, url, variant, keitai) {
	const page = keitai || !meta.pages ? null : viewedPage(url);
	const entry = page !== null ? meta.pages[encodePage(page)] : null;
	if (entry && !entry.d) {
		return {key: `page\n${encodePage(page)}\n${entry.v}\n${entry.s}\n${meta.pageSet}\n${variant}`, perPage: true, ttl: PAGE_CACHE_TTL};
	}
	return {key: `${meta.etag}\n${variant}`, perPage: false, ttl: EDGE_CACHE_TTL};
}

/** キャッシュを探す。ページごとのキャッシュは、メニューバーを最新のものに差し替えて返す。 */
export async function lookup(target, url, etag, {memoryOnly = false} = {}) {
	let entry = memory.get(target.key);
	if (entry && Date.now() - entry.at > target.ttl * 1000) {
		memory.delete(target.key);
		entry = null;
	}
	if (entry) {
		memory.delete(target.key);
		memory.set(target.key, entry);
	} else if (!memoryOnly) {
		entry = await edgeGet(url, target.key);
	}
	if (!entry) return null;
	return target.perPage ? withMenubar(entry, url, etag) : entry;
}

/** 描画結果を保存する。メニューバーは、データ全体の版ごとに別途保存する。 */
export function store(target, url, etag, entry, ctx, {edge = true} = {}) {
	const stored = {...entry, at: Date.now()};
	memory.set(target.key, stored);
	if (memory.size > RENDER_CACHE_ENTRIES) memory.delete(memory.keys().next().value);

	const tasks = [];
	if (edge) tasks.push(edgePut(url, target.key, entry, target.ttl));
	const html = new TextDecoder().decode(entry.body);
	const range = menubarRange(html);
	if (range && !menubars.has(etag)) {
		const fragment = html.slice(range.start, range.end);
		menubars.clear();
		menubars.set(etag, fragment);
		if (edge) tasks.push(edgePut(url, `menubar\n${etag}`, {status: 200, headers: [], body: new TextEncoder().encode(fragment)}, EDGE_CACHE_TTL));
	}
	const done = Promise.all(tasks).catch(e => console.warn('edge cache put failed', e));
	ctx?.waitUntil(done);
	return done;
}

async function withMenubar(entry, url, etag) {
	const html = new TextDecoder().decode(entry.body);
	const range = menubarRange(html);
	if (!range) return entry;

	let fragment = menubars.get(etag);
	if (fragment === undefined) {
		const cached = await edgeGet(url, `menubar\n${etag}`);
		if (!cached) return null; // 最新のメニューバーがないため、描画し直す
		fragment = new TextDecoder().decode(cached.body);
		menubars.clear();
		menubars.set(etag, fragment);
	}
	const body = new TextEncoder().encode(html.slice(0, range.start) + fragment + html.slice(range.end));
	return {...entry, body};
}

/** メニューバーの div の範囲（開始タグから対応する終了タグまで）を返す */
function menubarRange(html) {
	const start = html.indexOf(MENUBAR_START);
	if (start < 0) return null;
	let depth = 0;
	for (const m of html.slice(start).matchAll(/<(\/?)div\b[^>]*>/gi)) {
		depth += m[1] ? -1 : 1;
		if (depth === 0) return {start, end: start + m.index + m[0].length};
	}
	return null;
}

// --- データセンター共有のキャッシュ（Cache API）--------------------------------

async function edgeRequest(url, key) {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
	const hex = [...digest].map(b => b.toString(16).padStart(2, '0')).join('');
	return new Request(`${url.origin}/__render-cache/${hex}`);
}

async function edgeGet(url, key) {
	const res = await caches.default.match(await edgeRequest(url, key));
	if (!res) return null;
	const headers = new Headers(res.headers);
	headers.delete('cache-control');
	const original = res.headers.get('x-original-cache-control');
	if (original) headers.set('Cache-Control', original);
	headers.delete('x-original-cache-control');
	return {status: res.status, headers: [...headers], body: new Uint8Array(await res.arrayBuffer())};
}

async function edgePut(url, key, entry, ttl) {
	const headers = new Headers(entry.headers);
	if (headers.has('cache-control')) headers.set('X-Original-Cache-Control', headers.get('cache-control'));
	headers.set('Cache-Control', `public, max-age=${ttl}`);
	await caches.default.put(await edgeRequest(url, key), new Response(entry.body, {status: entry.status, headers}));
}
