// node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Runs code against copies of config.mjs and paths.mjs in a temporary folder, so your own settings aren't used.
function load({ files = {}, env = {}, code = '' }) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-')));
	for (const f of ['config.mjs', 'paths.mjs']) { fs.mkdirSync(path.join(dir, 'scripts/shared'), { recursive: true }); fs.copyFileSync(new URL(f, import.meta.url), path.join(dir, 'scripts/shared', f)); }
	for (const [f, s] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
		fs.writeFileSync(path.join(dir, f), s);
	}
	const { POWERRELAY_PROFILE, POWERRELAY_FILES, ENVIRONMENTS, DB_SERVER, CLIENT_WORKSPACES, ...clean } = process.env;
	const at = f => JSON.stringify(pathToFileURL(path.join(dir, 'scripts/shared', f)).href);
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const c = await import(${at('config.mjs')}), p = await import(${at('paths.mjs')}); ${code}`], { encoding: 'utf8', env: { ...clean, ...env } });
	fs.rmSync(dir, { recursive: true, force: true });
	return { ...r, dir };
}
const envs = '{"dev":{"workspace":"w","database":"d","customer":false}}';

test('an environment must say whether customers use it', () => {
	const r = load({ env: { ENVIRONMENTS: '{"dev":{"workspace":"w","database":"d"}}' } });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /"dev" needs .*"customer"/);
});

test('previews connect to the named environment, and unknown ones stop', () => {
	const env = { ENVIRONMENTS: envs, DB_CONNECTION: 'Server=s;Password=p;' };
	assert.match(load({ env, code: 'console.log(c.previewConnection("dev"))' }).stdout, /^Server=s;Password=p;Database=d;ApplicationIntent=ReadOnly;/);
	assert.match(load({ env, code: 'c.environment("prod")' }).stderr, /Unknown environment "prod"\. Options: dev/);
});

test("an environment's own server is used for checks and previews", () => {
	const ENVIRONMENTS = '{"dev":{"workspace":"w","database":"d","customer":false},"live":{"workspace":"w","database":"d","customer":true,"server":"sql.live"}}';
	const env = { ENVIRONMENTS, DB_SERVER: 'sql.dev', DB_CONNECTION: 'Server=sql.dev' };
	assert.equal(load({ env, code: 'console.log(c.serverOf("dev"), c.serverOf("live"))' }).stdout.trim(), 'sql.dev sql.live');
	assert.match(load({ env, code: 'c.previewConnection("live")' }).stderr, /DB_CONNECTION_LIVE is not set/);
	assert.match(load({ env: { ...env, DB_CONNECTION_LIVE: 'Server=sql.live' }, code: 'console.log(c.previewConnection("live"))' }).stdout, /^Server=sql\.live;/);
});

const show = 'console.log(c.need("DB_SERVER"), p.root)';
const two = { '.env': 'DB_SERVER=root', 'profiles/acme/.env': 'DB_SERVER=acme', 'profiles/globex/.env': 'DB_SERVER=globex' };

test('without profiles, .env next to the scripts is used', () => {
	const r = load({ files: { '.env': 'DB_SERVER=root' }, code: show });
	assert.equal(r.stdout.trim(), `root ${path.join(r.dir, 'powerbi_files')}`);
});

test('a profile has its own settings and files, whatever the shell has set', () => {
	const r = load({ files: two, env: { POWERRELAY_PROFILE: 'acme', DB_SERVER: 'shell', POWERRELAY_FILES: '/other' }, code: show });
	assert.equal(r.stdout.trim(), `acme ${path.join(r.dir, 'profiles', 'acme', 'powerbi_files')}`);
});

test('once there are profiles, one must be picked and must exist', () => {
	const none = load({ files: two, code: show });
	assert.equal(none.status, 1);
	assert.match(none.stderr, /Pick a profile .*Profiles: acme, globex/);
	assert.match(load({ files: two, env: { POWERRELAY_PROFILE: 'acmee' }, code: show }).stderr, /No profile named "acmee"/);
	assert.match(load({ files: two, env: { POWERRELAY_PROFILE: '../profiles' }, code: show }).stderr, /No profile named/);
});

test("a client's report goes to the client's own workspace, and is marked when it has none", () => {
	const env = {
		ENVIRONMENTS: '{"dev":{"workspace":"wdev","database":"d","customer":false},"live":{"workspace":"wlive","database":"d","customer":true},"eu":{"workspace":"weu","database":"d","customer":true}}',
		CLIENT_WORKSPACES: '{"acme":{"live":"wacme"},"acme_eu":{"live":"wacme_eu"}}',
	};
	const of = (name, e) => JSON.parse(load({ env, code: `console.log(JSON.stringify(c.workspaceOf("${name}", "${e}")))` }).stdout);
	assert.equal(of('Acme_Invoice', 'live').workspace, 'wacme');
	assert.equal(of('acme_eu_Invoice', 'live').workspace, 'wacme_eu');
	assert.equal(of('Invoice', 'live').workspace, 'wlive');
	assert.deepEqual([of('acme_Invoice', 'dev').shared, of('acme_Invoice', 'eu').shared, of('Invoice', 'eu').shared], [false, true, false]);
});
