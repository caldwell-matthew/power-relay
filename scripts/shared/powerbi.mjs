// Shared sign-in and Power BI and Fabric API helpers. Signs in as the service principal in .env. Nothing
// here writes to Power BI except fabricPost, refresh and the callers that use them.

import fs from 'fs';
import path from 'path';

import { visualDir } from './paths.mjs';
import { environment, environments, fail, need } from './config.mjs';
export { fail };

const API = 'https://api.powerbi.com/v1.0/myorg/';
const FABRIC = 'https://api.fabric.microsoft.com/v1/';
export const POWERBI_RESOURCE = 'https://analysis.windows.net/powerbi/api';
const FABRIC_RESOURCE = 'https://api.fabric.microsoft.com';

export const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
// Moves a file or folder that is about to be replaced into backups\ next to it, and returns where it went.
export function setAside(p) {
	const { dir, name, ext } = fs.statSync(p).isDirectory() ? { dir: path.dirname(p), name: path.basename(p), ext: '' } : path.parse(p);
	const old = path.join(dir, 'backups', `${name}_${stamp()}${ext}`);
	fs.mkdirSync(path.dirname(old), { recursive: true });
	fs.renameSync(p, old);
	return old;
}

// The folder with a report's editable text (from relay get). env is only needed if several have one.
export function textCopy(name, env) {
	if (env) environment(env);
	const found = (env ? [env] : Object.keys(environments)).map(e => path.join(visualDir, e, name)).filter(d => fs.existsSync(path.join(d, 'source.json')));
	if (!found.length) fail(`No text copy of ${name} in ${path.join(visualDir, env || '<env>')}. Run: relay get "${name}" --env ${env || '<env>'}`);
	if (found.length > 1) fail(`There are text copies of ${name} from ${found.map(d => path.basename(path.dirname(d))).join(' and ')}. Pick one with --env.`);
	return found[0];
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

// POST to the tenant's Microsoft Entra sign-in endpoint. Errors come back as { error, error_description }.
export async function oauth(endpoint, params) {
	const res = await fetch(`https://login.microsoftonline.com/${need('POWERBI_TENANT_ID')}/oauth2/v2.0/${endpoint}`, { method: 'POST', body: new URLSearchParams(params) });
	return res.json();
}

// Authorization header for an API, signed in as the service principal. Tokens last at least an hour, so
// a long run signs in again after 50 minutes.
const tokens = {};
async function appHeaders(resource = POWERBI_RESOURCE) {
	if (!(tokens[resource]?.until > Date.now())) tokens[resource] = {
		until: Date.now() + 50 * 60000,
		reply: oauth('token', { grant_type: 'client_credentials', client_id: need('POWERBI_CLIENT_ID'), client_secret: need('POWERBI_CLIENT_SECRET'), scope: resource + '/.default' }),
	};
	const t = await tokens[resource].reply;
	if (!t.access_token) fail('Power BI sign-in failed: ' + (t.error_description || t.error));
	return { Authorization: 'Bearer ' + t.access_token };
}

// fetch, signed in. When the service says it's busy (429, the request was not carried out), waits as long
// as it asks and tries again.
async function send(url, resource, { method = 'GET', body } = {}) {
	for (let attempt = 0; ; attempt++) {
		const h = await appHeaders(resource), form = body instanceof FormData;
		if (body && !form) h['Content-Type'] = 'application/json';
		const res = await fetch(url, { method, headers: h, body: body && !form ? JSON.stringify(body) : body });
		const wait = Number(res.headers.get('retry-after')) || 30;
		if (res.status !== 429 || attempt === 5 || wait > 300) return res;
		console.error(`Power BI is busy, trying again in ${wait}s`);
		await sleep(wait * 1000);
	}
}

// Calls get() until done(state), and gives up after some minutes: a job can get stuck in Power BI.
export async function waitFor(what, get, done, { every = 5, minutes = 30, tick } = {}) {
	for (const end = Date.now() + minutes * 60000; Date.now() < end;) {
		await sleep(every * 1000);
		const state = await get();
		if (done(state)) return state;
		tick?.();
	}
	throw new Error(`${what} was still not finished after ${minutes} minutes, so relay stopped waiting. It may still finish in Power BI.`);
}

// body: a plain object (sent as JSON) or FormData (a file upload).
export async function api(url, { raw, method = 'GET', body } = {}) {
	const res = await send(API + url, POWERBI_RESOURCE, { method, body });
	if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${(await res.text()).slice(0, 300)}`);
	if (raw) return Buffer.from(await res.arrayBuffer());
	const text = await res.text();
	return text ? JSON.parse(text) : {};
}

// POST to a Fabric endpoint (the item definition APIs, PBIR/TMDL, are Fabric APIs), following the long-running operation if it returns 202.
// Returns the operation's result (getDefinition) or null (updateDefinition).
export async function fabricPost(url, body) {
	let res = await send(FABRIC + url, FABRIC_RESOURCE, { method: 'POST', body });
	if (res.status === 202) {
		const op = res.headers.get('location');
		const state = await waitFor(url, async () => (await send(op, FABRIC_RESOURCE)).json(), s => ['Succeeded', 'Failed'].includes(s.status), { every: 2 });
		if (state.status === 'Failed') throw new Error(`${url} failed: ${JSON.stringify(state.error || state)}`);
		res = await send(op + '/result', FABRIC_RESOURCE);
		if (res.status === 400 || res.status === 404) return null; // operations without a result
	}
	if (!res.ok) throw new Error(`POST ${url} -> ${res.status} ${(await res.text()).slice(0, 500)}`);
	const text = await res.text();
	return text ? JSON.parse(text) : null;
}

export const getDefinition = async url => (await fabricPost(url)).definition.parts;

// A published report's definition: { report: parts (PBIR), model: parts (TMDL) }.
export async function definitions(r) {
	const [report, model] = await Promise.all([
		getDefinition(`workspaces/${r.ws}/reports/${r.id}/getDefinition`),
		getDefinition(`workspaces/${r.ws}/semanticModels/${r.datasetId}/getDefinition?format=TMDL`),
	]);
	return { report, model };
}

export function writeParts(dir, parts) {
	for (const p of parts) {
		const out = path.join(dir, ...p.path.split('/'));
		fs.mkdirSync(path.dirname(out), { recursive: true });
		fs.writeFileSync(out, Buffer.from(p.payload, 'base64'));
	}
}

// In a text copy but not part of the definition, so never compared or sent: item metadata, and the files
// Power BI Desktop keeps for itself (cache.abf is a copy of the data).
const NOT_SENT = ['.platform', '.pbi/localSettings.json', '.pbi/cache.abf'];
export const sentParts = parts => parts.filter(p => !NOT_SENT.includes(p.path));

// The reverse of writeParts, without the files above.
export function readParts(dir, rel = '') {
	return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap(d => {
		const p = rel ? rel + '/' + d.name : d.name;
		if (d.isDirectory()) return readParts(dir, p);
		if (NOT_SENT.includes(p)) return [];
		return [{ path: p, payload: fs.readFileSync(path.join(dir, p)).toString('base64'), payloadType: 'InlineBase64' }];
	});
}

// Compares JSON files by value and TMDL ignoring line endings and trailing whitespace, so reformatting
// (JSON.stringify shortening 568.59046252288783, Power BI normalizing TMDL) doesn't count as a change.
export function sameParts(a, b) {
	a = sentParts(a); b = sentParts(b);
	if (a.length !== b.length) return false;
	const other = Object.fromEntries(b.map(p => [p.path, p.payload]));
	const text = s => Buffer.from(s, 'base64').toString('utf8').replace(/^﻿/, '');
	const tmdl = s => text(s).split(/\r?\n/).map(l => l.trimEnd()).join('\n').trimEnd();
	return a.every(p => {
		if (!(p.path in other)) return false;
		if (other[p.path] === p.payload) return true;
		if (p.path.endsWith('.tmdl')) return tmdl(p.payload) === tmdl(other[p.path]);
		if (!p.path.endsWith('.json')) return false;
		try {
			return JSON.stringify(JSON.parse(text(p.payload))) === JSON.stringify(JSON.parse(text(other[p.path])));
		} catch {
			return false;
		}
	});
}

export function envs(env) {
	need('ENVIRONMENTS');
	if (!env) fail('--env is required (' + Object.keys(environments).join(', ') + ', or all)');
	if (env === 'all') return Object.keys(environments);
	environment(env);
	return [env];
}

export async function powerBiReports(env) {
	const ws = environment(env).workspace;
	const [{ value: reports }, { value: datasets }] = await Promise.all([api(`groups/${ws}/reports`), api(`groups/${ws}/datasets`)]);
	const byId = Object.fromEntries(datasets.map(d => [d.id, d]));
	return reports
		.filter(r => r.reportType === 'PowerBIReport')
		.map(r => ({ ...r, env, ws, dataset: byId[r.datasetId] }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

export async function findReport(env, name) {
	return (await powerBiReports(env)).find(x => x.name === name) || fail(`${name} not found in ${env}`);
}

// Refreshes a dataset and waits for it. Throws if it fails.
export async function refresh(ws, datasetId, tick) {
	const url = `groups/${ws}/datasets/${datasetId}/refreshes`;
	await api(url, { method: 'POST', body: { notifyOption: 'NoNotification' } });
	const last = await waitFor('The refresh', async () => (await api(url + '?$top=1')).value[0], s => s && s.status !== 'Unknown', { minutes: 120, tick });
	if (last.status !== 'Completed') throw new Error(`refresh ${last.status}: ${last.serviceExceptionJson || ''}`);
}

// Has Power BI export a report as a PDF and returns it as a Buffer.
async function exportPdf(ws, id, body, tick) {
	const base = `groups/${ws}/reports/${id}`;
	const job = await api(`${base}/ExportTo`, { method: 'POST', body: { format: 'PDF', ...body } });
	const state = await waitFor('The render', () => api(`${base}/exports/${job.id}`), s => ['Succeeded', 'Failed'].includes(s.status), { every: 3, tick });
	if (state.status !== 'Succeeded') throw new Error(`render failed: ${state.error ? `${state.error.code}: ${state.error.message}` : JSON.stringify(state)}`);
	return api(`${base}/exports/${job.id}/file`, { raw: true });
}

// parameterValues: [{ name, value }]; parameters not listed use the report's defaults.
export const renderPaginated = (ws, id, parameterValues, tick) => exportPdf(ws, id, { paginatedReportConfiguration: { parameterValues } }, tick);

// Renders a Power BI report. Service principals can't run DAX against datasets with
// row-level security, but ExportTo accepts an effective identity, so `org` shows the report as that org
// sees it. The models need one role (RLS_ROLE) that filters on the user name, e.g. Orgs[Org] = USERNAME().
export async function renderPdf(r, org) {
	const conf = org ? { identities: [{ username: org, roles: [need('RLS_ROLE')], datasets: [r.datasetId] }] } : {};
	return exportPdf(r.ws, r.id, { powerBIReportConfiguration: conf });
}
