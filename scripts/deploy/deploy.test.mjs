// node --test. Runs the commands that change many items at once against a made-up Power BI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Loaded before the command: answers every request, prints the ones that change something, and doesn't wait.
const FAKE = `
const json = (o, status = 200) => new Response(JSON.stringify(o), { status });
const wait = setTimeout; globalThis.setTimeout = (f, ms, ...a) => wait(f, Math.min(ms, 1), ...a);
const me = '11111111-1111-1111-1111-111111111111', report = (id, name, datasetId) => ({ id, name, datasetId, reportType: 'PowerBIReport' });
globalThis.fetch = async (url, { method = 'GET' } = {}) => {
	const u = String(url).replace(/^https:..api.powerbi.com.v1.0.myorg./, '');
	if (u.includes('devicecode')) return json({ device_code: 'd', message: 'code', interval: 1 });
	if (u.includes('login.microsoftonline.com')) return json({ access_token: 't' });
	if (method !== 'GET') console.log(method + ' ' + u);
	if (u === 'groups') return json({ value: [{ id: 'wdev', name: 'Dev' }] });
	if (u.startsWith('gateways/')) return json({ value: [{ id: 'g', connectionDetails: '{"server":"new","database":"db"}' }] });
	if (u.endsWith('/reports')) return json({ value: [report('r1', 'A', 'shared'), report('r2', 'B', 'shared')] });
	if (u.endsWith('/datasets')) return json({ value: ['Broken', 'Sales', 'Stock'].map(n => ({ id: n, name: n, configuredBy: me, isRefreshable: true })) });
	if (u.includes('Broken/')) return json({}, 403);
	if (u.endsWith('/parameters')) return json({ value: [{ name: 'Server', currentValue: 'old' }] });
	if (u.endsWith('/datasources')) return json({ value: [{ datasourceType: 'Sql', gatewayId: 'gw', connectionDetails: { server: 'old', database: 'db' } }] });
	if (u.includes('refreshes?')) return json({ value: [{ status: u.includes('Stock') ? 'Failed' : 'Completed' }] });
	if (u.includes('/artifacts')) return json({ reports: [{ artifactId: 'r1', targetArtifactId: 'r1' }], datasets: [{ artifactId: 'shared', artifactDisplayName: 'Shared model', targetArtifactId: 'shared' }] });
	return json({});
};`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, 'fake.mjs'), FAKE);
// Copies of the scripts, so your own settings aren't used.
for (const f of ['shared/config.mjs', 'shared/paths.mjs', 'shared/powerbi.mjs', 'shared/util.mjs', 'deploy/pipeline.mjs', 'deploy/rules.mjs', 'deploy/switch-db-server.mjs']) {
	fs.mkdirSync(path.dirname(path.join(dir, 'scripts', f)), { recursive: true });
	fs.copyFileSync(path.join(import.meta.dirname, '..', f), path.join(dir, 'scripts', f));
}
const { POWERRELAY_PROFILE, NODE_OPTIONS, ...clean } = process.env;
const env = {
	...clean, POWERBI_TENANT_ID: 't', POWERBI_CLIENT_ID: 'c', POWERBI_CLIENT_SECRET: 's', PIPELINE_ID: 'p', PIPELINE_NUMBER: '1', POWERBI_CLUSTER_URL: 'https://cluster.example',
	ENVIRONMENTS: '{"dev":{"workspace":"wdev","database":"db","customer":false},"production":{"workspace":"wprod","database":"db","customer":true}}',
	DB_SERVER: 'new', OLD_DB_SERVER: 'old', GATEWAY_ID: 'gw', SERVER_PARAMETER: 'Server', DATABASE_PARAMETER: '', DEV_ONLY_REPORTS: '', CLIENT_WORKSPACES: '',
};
const run = (script, ...args) => {
	const r = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(dir, 'fake.mjs')).href, path.join(dir, 'scripts/deploy', script), ...args], { encoding: 'utf8', env });
	return { status: r.status, out: r.stdout + r.stderr };
};
const posts = r => r.out.split('\n').filter(l => l.startsWith('POST '));

test('switch-db changes nothing on a mistyped, empty or unknown --only', () => {
	for (const args of [['--onyl', 'Stock'], ['--only'], ['--only', ''], ['--only', 'Stok']]) {
		const r = run('switch-db-server.mjs', 'Dev', '--yes', ...args);
		assert.equal(r.status, 1, r.out);
		assert.deepEqual(posts(r), []);
	}
});

test('switch-db carries on past an unreadable dataset, and reports it and a failed refresh', () => {
	const r = run('switch-db-server.mjs', 'Dev', '--yes');
	assert.equal(r.status, 1);
	assert.match(r.out, /dataset Broken: .*403/);
	assert.match(r.out, /dataset Stock: switched, but refresh Failed/);
	assert.ok(posts(r).includes('POST groups/wdev/datasets/Sales/Default.UpdateParameters'));
	assert.equal(run('switch-db-server.mjs', 'Dev', '--yes', '--only', 'Sales').status, 0);
});

test('reports that share a dataset refresh it once', () => {
	assert.equal(posts(run('pipeline.mjs', 'check', 'A', 'B', '--env', 'dev', '--refresh')).length, 1);
});

test('a deploy dry run names the datasets and the other reports that use them', () => {
	const r = run('pipeline.mjs', 'deploy', 'A', '--from', 'dev', '--to', 'production');
	assert.equal(r.status, 0, r.out);
	assert.match(r.out, /Shared model +dataset shared -> shared\n +also used in production by: B\n/);
	assert.deepEqual(posts(r), []);
});

test('a check of nothing is an error, not an all-clear', () => {
	for (const [script, ...args] of [['pipeline.mjs', 'check', '--env', 'dev'], ['rules.mjs', 'check', '--stage', 'prod'], ['rules.mjs', 'check', '--stage', 'dev']]) {
		const r = run(script, ...args);
		assert.equal(r.status, 1, r.out);
		assert.doesNotMatch(r.out, /OK|No problems/);
	}
});
