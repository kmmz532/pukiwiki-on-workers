// PukiWiki のデータディレクトリを R2 と同期する。
//
// R2 のレイアウト
//   manifest.json           書き込みのコミット点で、etag による楽観ロックに使用する。
//                           {shards: [シャードのキー × SHARDS], lazy: [{p, t, l}], pages: {ページ名の16進: {v, s, w, d}}, pageSet}
//   pack/<n>-<uuid>.bin.gz  小さなファイル（wiki/、diff/、cache/、counter/、attach/*.log）をパスのハッシュで
//                           SHARDS 個に分割したアーカイブ。書き込み時は変更のあったシャードのみ新しいキーで作り直す。
//   files/<path>            遅延ファイル（添付ファイルの本体、backup/）。1ファイルを1オブジェクトとして保存する。
//                           pages はページごとの版（描画キャッシュの区別に使用する）。pageSet はページの一覧の版。
//   pack.bin.gz             旧形式（単一の pack）。読み込みに対応し、次の書き込みで manifest 形式に移行する。
//
// isolate 内では MEMFS に展開した状態を保持し、manifest の etag のみを確認する。
// 遅延ファイルは空のプレースホルダを置き、リクエストに必要なものだけを R2 から読み込む。
// プレースホルダの stat は記録済みのサイズを返すため、filesize() などは中身を読まずに正しく動作する。
import seedBin from '../build/seed.bin';
import {decodeArchive, encodeArchive, gzip, gunzip} from './archive.js';
import {DOCROOT} from './php.js';
import {DATA_DIRS, REFRESH_INTERVAL} from '../config/settings.js';

export const MANIFEST_KEY = 'manifest.json';
const LEGACY_PACK_KEY = 'pack.bin.gz';
const LEGACY_LAZY_INDEX = '.lazy.json';
const SHARDS = 16;
const FETCH_CONCURRENCY = 20;
const REFRESH_RETRIES = 3;

// manifest がない場合に etag の代わりに使用する値
const SEED = 'seed';
const LEGACY = 'legacy';

export const isLazy = p => p.startsWith('backup/') || (p.startsWith('attach/') && !p.endsWith('.log'));

// 文字列の FNV-1a ハッシュ
const fnv1a = text => {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
};

// パスからシャード番号を求める
const shardOf = p => fnv1a(p) % SHARDS;

// ほかのページの内容や一覧を表示するブロック型プラグイン。これを含むページはページごとにキャッシュしない。
const DYNAMIC_PLUGIN = /^#(?:ls2?|include|includesubmenu|recent|popular|calendar\w*|online|counter|related|navi|tracker_list|bugtrack_list|pcomment|yetlist|showrss|lookup|random|versionlist|deleted|filelist|list|map)\b/m;

export class WikiState {
	constructor(php) {
		this.php = php;
		this.etag = null;                          // 展開済みの manifest の etag（または SEED、LEGACY）
		this.shardKeys = new Array(SHARDS).fill(null);
		this.known = new Map();                    // 最後に同期した時点の {path: {t, l, mt}}
		this.loaded = new Set();                   // 中身を読み込み済みの遅延ファイル
		this.placeholders = new Map();             // 未読み込みの遅延ファイル（フルパス -> {t, l}）
		this.pages = null;                         // ページごとの版（manifest の pages）
		this.pageSet = null;                       // ページの一覧の版（manifest の pageSet）
		this.checkedAt = 0;                        // 最後に R2 を確認した時刻
		this.patchStat();
	}

	get FS() {
		return this.php.FS;
	}

	/** R2 の manifest を読み込み済みかどうか（初期データや旧形式の場合は false） */
	get hasManifest() {
		return Boolean(this.etag) && this.etag !== SEED && this.etag !== LEGACY;
	}

	/** プレースホルダの stat が記録済みのサイズを返すようにする（PHP の stat 系システムコールは FS.stat を経由する） */
	patchStat() {
		const FS = this.FS;
		const stat = FS.stat.bind(FS);
		FS.stat = (path, dontFollow) => {
			const st = stat(path, dontFollow);
			if (st.size !== 0 || !this.placeholders.size) return st;
			const full = path.startsWith('/') ? path : `${FS.cwd()}/${path}`.replace(/\/\.\//g, '/');
			const ph = this.placeholders.get(full);
			// PHP が書き換えたファイルには適用しない
			if (!ph || st.mtime.getTime() !== ph.t) return st;
			return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {size: ph.l});
		};
	}

	/**
	 * R2 の最新状態を FS に反映する。変化がなければ何もしない。
	 * @param {boolean} force false の場合、直近 REFRESH_INTERVAL 以内の確認結果を信用して R2 に問い合わせない。
	 *   他の isolate での更新は最大その時間だけ遅れて反映されるが、書き込みは etag の条件付き put のため安全である。
	 */
	async refresh(bucket, force = false) {
		if (!force && this.etag && Date.now() - this.checkedAt < REFRESH_INTERVAL) return;
		this.checkedAt = Date.now();

		for (let attempt = 1; ; attempt++) {
			try {
				return await this.refreshOnce(bucket);
			} catch (e) {
				// 読み込み中に他の isolate がシャードを差し替えた場合などに発生する
				if (attempt >= REFRESH_RETRIES) throw e;
				console.warn('refresh retry', e);
				this.etag = null;
			}
		}
	}

	async refreshOnce(bucket) {
		const hasManifest = this.hasManifest;
		const obj = hasManifest
			? await bucket.get(MANIFEST_KEY, {onlyIf: {etagDoesNotMatch: this.etag}})
			: await bucket.get(MANIFEST_KEY);

		if (!obj) {
			if (this.etag === SEED || this.etag === LEGACY) return;
			const legacy = await bucket.get(LEGACY_PACK_KEY);
			if (legacy) {
				const files = decodeArchive(await gunzip(new Uint8Array(await legacy.arrayBuffer())));
				const indexEntry = files.find(f => f.p === LEGACY_LAZY_INDEX);
				const lazy = indexEntry ? JSON.parse(new TextDecoder().decode(indexEntry.data)) : [];
				this.reset();
				this.writeShardFiles(files.filter(f => f !== indexEntry));
				this.syncPlaceholders(lazy);
				this.etag = LEGACY;
			} else {
				this.reset();
				this.writeShardFiles(decodeArchive(seedBin));
				this.etag = SEED;
			}
			return;
		}
		if (!('body' in obj) || obj.etag === this.etag) return;

		const manifest = await obj.json();
		const full = !hasManifest;
		const targets = manifest.shards
			.map((key, i) => (full || key !== this.shardKeys[i]) ? i : -1)
			.filter(i => i >= 0);
		const shards = await Promise.all(targets.map(async i => {
			const shard = await bucket.get(manifest.shards[i]);
			if (!shard) throw new Error(`shard not found: ${manifest.shards[i]}`);
			return decodeArchive(await gunzip(new Uint8Array(await shard.arrayBuffer())));
		}));

		if (full) {
			this.reset();
		} else {
			// 差し替えるシャードに属していたファイルを削除する
			const replaced = new Set(targets);
			for (const p of [...this.known.keys()]) {
				if (!isLazy(p) && replaced.has(shardOf(p))) this.remove(p);
			}
		}
		for (const files of shards) this.writeShardFiles(files);
		this.syncPlaceholders(manifest.lazy);
		this.shardKeys = manifest.shards;
		this.pages = manifest.pages ?? null;
		this.pageSet = manifest.pageSet ?? null;
		this.etag = obj.etag;
	}

	reset() {
		this.pages = null;
		this.pageSet = null;
		for (const dir of DATA_DIRS) {
			rmTree(this.FS, `${DOCROOT}/${dir}`);
			this.FS.mkdirTree(`${DOCROOT}/${dir}`);
		}
		this.known = new Map();
		this.loaded = new Set();
		this.placeholders = new Map();
		this.shardKeys = new Array(SHARDS).fill(null);
	}

	writeShardFiles(files) {
		for (const f of files) {
			this.write(f.p, f.data, f.t);
			if (isLazy(f.p)) this.loaded.add(f.p); // 初期データなどに遅延ファイルが含まれていた場合
		}
	}

	/** 遅延ファイルの一覧に合わせてプレースホルダを置き直す（内容が変わらないものは維持する） */
	syncPlaceholders(lazy) {
		const next = new Map(lazy.map(e => [e.p, e]));
		for (const p of [...this.known.keys()]) {
			if (isLazy(p) && !next.has(p)) this.remove(p);
		}
		for (const e of next.values()) {
			const prev = this.known.get(e.p);
			if (prev && prev.t === e.t && prev.l === e.l) continue;
			this.loaded.delete(e.p);
			this.write(e.p, new Uint8Array(0), e.t, e.l);
			this.placeholders.set(`${DOCROOT}/${e.p}`, {t: e.t, l: e.l});
		}
	}

	write(p, data, t, size = data.byteLength) {
		const full = `${DOCROOT}/${p}`;
		this.FS.mkdirTree(full.slice(0, full.lastIndexOf('/')));
		this.FS.writeFile(full, data);
		this.FS.utime(full, t, t);
		this.placeholders.delete(full);
		this.known.set(p, {t, l: size, mt: this.FS.lstat(full).mtime.getTime()});
	}

	remove(p) {
		const full = `${DOCROOT}/${p}`;
		try { this.FS.unlink(full); } catch { /* 存在しない場合は無視する */ }
		this.known.delete(p);
		this.loaded.delete(p);
		this.placeholders.delete(full);
	}

	/** 遅延ファイルのうち、条件に一致するものを R2 から読み込む */
	async ensure(bucket, match) {
		const targets = [...this.known.keys()].filter(p => isLazy(p) && !this.loaded.has(p) && match(p));
		for (let i = 0; i < targets.length; i += FETCH_CONCURRENCY) {
			await Promise.all(targets.slice(i, i + FETCH_CONCURRENCY).map(async p => {
				const obj = await bucket.get(`files/${p}`);
				if (!obj) return;
				const {t} = this.known.get(p);
				this.write(p, new Uint8Array(await obj.arrayBuffer()), t);
				this.loaded.add(p);
			}));
		}
	}

	/** 前回の同期以降の変更を調べる（プレースホルダのサイズは stat の上書きにより記録済みの値になる） */
	diff() {
		const current = new Map();
		for (const dir of DATA_DIRS) listFiles(this.FS, `${DOCROOT}/${dir}`, dir, current);

		const changed = [];
		const removed = [];
		for (const [p, st] of current) {
			const prev = this.known.get(p);
			if (!prev || prev.mt !== st.mt || prev.l !== st.l) changed.push(p);
		}
		for (const p of this.known.keys()) if (!current.has(p)) removed.push(p);
		return {current, changed, removed};
	}

	/**
	 * ページごとの版を求める。
	 * v は本文と添付ファイルの更新日時の最大値、s は本文のサイズ、w は本文の更新日時、d は動的なプラグインを含むかどうか。
	 */
	pageIndex(current) {
		const pages = {};
		for (const [p, st] of current) {
			const wiki = p.match(/^wiki\/([0-9A-F]+)\.txt$/);
			const attach = wiki ? null : p.match(/^attach\/([0-9A-F]+)_/);
			const hex = wiki?.[1] ?? attach?.[1];
			if (!hex) continue;
			const entry = pages[hex] ??= {v: 0, s: 0, w: 0, d: 0};
			entry.v = Math.max(entry.v, st.mt);
			if (wiki) {
				entry.w = st.mt;
				entry.s = st.l;
			}
		}
		for (const [hex, entry] of Object.entries(pages)) {
			if (!entry.w) {
				// 本文のない（削除済みのページの）添付ファイル
				delete pages[hex];
				continue;
			}
			const prev = this.pages?.[hex];
			entry.d = prev && prev.w === entry.w && prev.s === entry.s ? prev.d
				: Number(DYNAMIC_PLUGIN.test(this.FS.readFile(`${DOCROOT}/wiki/${hex}.txt`, {encoding: 'utf8'})));
		}
		return pages;
	}

	/**
	 * 変更を R2 に書き込む。
	 * @returns {Promise<boolean>} 他の isolate が先に書き込んでいた（競合した）場合は false
	 */
	async commit(bucket, {current, changed, removed}) {
		const migrating = this.etag === SEED || this.etag === LEGACY;
		if (!changed.length && !removed.length) return true;

		for (const p of changed) {
			if (this.placeholders.has(`${DOCROOT}/${p}`)) {
				// 中身を読み込まずに書き換えられた遅延ファイルは、データが失われるため書き込まない
				throw new Error(`lazy file modified without being loaded: ${p}`);
			}
		}

		// 変更のあったシャード（manifest 形式への移行時は全シャード）を作り直す
		const dirty = new Set();
		for (const p of [...changed, ...removed]) if (!isLazy(p)) dirty.add(shardOf(p));
		if (migrating) for (let i = 0; i < SHARDS; i++) dirty.add(i);

		const shardFiles = new Map([...dirty].map(i => [i, []]));
		const lazy = [];
		for (const [p, st] of current) {
			if (isLazy(p)) {
				lazy.push({p, t: st.mt, l: st.l});
			} else if (shardFiles.has(shardOf(p))) {
				shardFiles.get(shardOf(p)).push({p, t: st.mt, data: this.FS.readFile(`${DOCROOT}/${p}`)});
			}
		}

		const newKeys = [...this.shardKeys];
		const written = [];
		await Promise.all([
			...changed.filter(isLazy).map(p => bucket.put(`files/${p}`, this.FS.readFile(`${DOCROOT}/${p}`))),
			...[...shardFiles].map(async ([i, files]) => {
				const key = `pack/${i}-${crypto.randomUUID()}.bin.gz`;
				await bucket.put(key, await gzip(encodeArchive(files)), {httpMetadata: {contentType: 'application/gzip'}});
				newKeys[i] = key;
				written.push(key);
			}),
		]);

		const options = {httpMetadata: {contentType: 'application/json'}};
		if (!migrating) options.onlyIf = {etagMatches: this.etag};
		const pages = this.pageIndex(current);
		const pageSet = fnv1a(Object.keys(pages).sort().join(',')).toString(36);
		const result = await bucket.put(MANIFEST_KEY, JSON.stringify({shards: newKeys, lazy, pages, pageSet}), options);
		if (!result) {
			await bucket.delete(written);
			this.etag = null; // 次回の refresh で読み直す
			return false;
		}

		// manifest のコミット後に、不要になったオブジェクトを削除する
		const garbage = [
			...[...dirty].map(i => this.shardKeys[i]).filter(Boolean),
			...removed.filter(isLazy).map(p => `files/${p}`),
		];
		if (this.etag === LEGACY) garbage.push(LEGACY_PACK_KEY);
		if (garbage.length) await bucket.delete(garbage);

		this.etag = result.etag;
		this.shardKeys = newKeys;
		this.pages = pages;
		this.pageSet = pageSet;
		this.known = new Map();
		for (const [p, st] of current) this.known.set(p, {t: st.mt, l: st.l, mt: st.mt});
		for (const p of changed) if (isLazy(p)) this.loaded.add(p);
		for (const p of removed) {
			this.loaded.delete(p);
			this.placeholders.delete(`${DOCROOT}/${p}`);
		}
		return true;
	}
}

function listFiles(FS, full, rel, out) {
	let names;
	try {
		names = FS.readdir(full);
	} catch {
		return;
	}
	for (const name of names) {
		if (name === '.' || name === '..') continue;
		const childFull = `${full}/${name}`;
		const childRel = `${rel}/${name}`;
		const st = FS.stat(childFull);
		if (FS.isDir(st.mode)) {
			listFiles(FS, childFull, childRel, out);
		} else {
			out.set(childRel, {mt: st.mtime.getTime(), l: st.size});
		}
	}
}

function rmTree(FS, full) {
	let names;
	try {
		names = FS.readdir(full);
	} catch {
		return;
	}
	for (const name of names) {
		if (name === '.' || name === '..') continue;
		const child = `${full}/${name}`;
		if (FS.isDir(FS.lstat(child).mode)) {
			rmTree(FS, child);
		} else {
			FS.unlink(child);
		}
	}
	FS.rmdir(full);
}
