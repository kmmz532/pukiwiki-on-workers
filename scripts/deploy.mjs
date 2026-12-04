// wrangler deploy を実行する
// SITE_DOMAIN（環境変数または .env）が設定されていれば、カスタムドメインとして渡す
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';

if (fs.existsSync('.env')) process.loadEnvFile('.env');

const args = ['wrangler', 'deploy'];
const domain = process.env.SITE_DOMAIN?.trim();
if (domain) args.push('--domain', domain);

const result = spawnSync('npx', args, {stdio: 'inherit', shell: process.platform === 'win32'});
process.exit(result.status ?? 1);
