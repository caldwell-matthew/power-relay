// Deployment pipeline rules, through the API the Power BI web page itself uses (Microsoft publishes no
// API for rules). Only an item's owner can change its rules and this API refuses app sign-ins, so it
// signs in as you with a device code: it prints a code to enter at microsoft.com/devicelogin, once per
// run. The token is kept in memory only.
//
//   relay rules list   [--stage <stage|all>] [--only <name>]   every rule on every item
//   relay rules check  [--stage <stage|all>]                    only the rules that look wrong
//   relay rules set    <stage> <item> <parameter>=<value> [--yes]
//   relay rules delete <stage> <item> <parameter>          [--yes]
//
// <stage> is one of the ENVIRONMENTS in .env (the stage an item is deployed TO; the first has no rules).
// An item is a dataset or paginated report name. set and delete are dry runs unless --yes. check expects
// each dataset's DATABASE_PARAMETER rule to name its own stage's database, a SERVER_PARAMETER rule only
// for an environment with its own "server", and no data source rule on OLD_DB_SERVER.
//
// The web API (found by watching the Power BI page, 2026-11):
//   GET  almpipelines/<id>                     stages, and per stage each item and the item it came from
//   POST almpipelines/<id>/DiscoverArtifacts   { artifacts: [{ sourceObjectId, targetObjectId, type }] }
//                                              -> per item: the rules it has (rulesData) and could have
//   POST almpipelines/<id>/stages/<order>/configuration
//                                              replaces an item's whole rule list

import crypto from 'crypto';
import fs from 'fs';

import { databaseParam, environments, need, serverParam } from '../shared/config.mjs';
import { POWERBI_RESOURCE, api, fail, oauth, sleep } from '../shared/powerbi.mjs';
import { readArgs } from '../shared/util.mjs';

// Microsoft's public client for Power BI PowerShell (MicrosoftPowerBIMgmt), which allows device-code sign-in.
const PUBLIC_CLIENT = 'ea0616ba-638b-4df5-95b9-636659ae5121';
const STAGES = Object.keys(environments); // by stage order; 0 has no rules
const OLD_SERVER = process.env.OLD_DB_SERVER?.split(',')[0]; // without the port

// The Power BI cluster the tenant's web page talks to, and the deployment pipeline's internal number.
let auth, cluster, PIPELINE;
async function signIn() {
	need('ENVIRONMENTS');
	cluster = new URL('/metadata/', need('POWERBI_CLUSTER_URL')).href;
	PIPELINE = need('PIPELINE_NUMBER');
	const code = await oauth('devicecode', { client_id: PUBLIC_CLIENT, scope: POWERBI_RESOURCE + '/.default' });
	if (!code.device_code) fail('Sign-in failed: ' + (code.error_description || code.error));
	console.error(code.message); // "To sign in, use a web browser to open ... and enter the code ..."
	let wait = code.interval || 5, t;
	do {
		await sleep(wait * 1000);
		t = await oauth('token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: PUBLIC_CLIENT, device_code: code.device_code });
		if (t.error === 'slow_down') wait += 5;
	} while (t.error === 'authorization_pending' || t.error === 'slow_down');
	if (!t.access_token) fail('Sign-in failed: ' + (t.error_description || t.error));
	auth = 'Bearer ' + t.access_token;
}

async function web(method, url, body) {
	const res = await fetch(cluster + url, {
		method,
		headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json;charset=UTF-8', 'X-PowerBI-HostEnv': 'Power BI Web App' },
		body: body && JSON.stringify(body),
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text.slice(0, 300)}`);
	return text ? JSON.parse(text) : {};
}

// Items deployed to each stage, with names (from the public API) and their current rules.
async function load(stageFilter, only) {
	const pipeline = await web('GET', `almpipelines/${PIPELINE}`);
	const stages = [];
	for (const s of pipeline.stages) {
		const name = STAGES[s.stageOrder];
		if (!s.stageOrder || !name || (stageFilter !== 'all' && stageFilter !== name)) continue;
		const ws = s.folder.objectId;
		const [{ value: datasets }, { value: reports }] = await Promise.all([api(`groups/${ws}/datasets`), api(`groups/${ws}/reports`)]);
		const names = Object.fromEntries([...datasets, ...reports].map(x => [x.id, x.name]));
		const m = s.artifactsMetadata;
		const items = [...m.datasetsMetadata, ...m.reportsMetadata.filter(r => r.artifactType === 'rdlreport')]
			.map(a => ({ type: a.artifactType, target: a.almArtifactObjectId, source: a.almSourceObjectId, name: names[a.almArtifactObjectId] || a.almArtifactObjectId }))
			.filter(a => only === undefined || a.name === only)
			.sort((a, b) => a.name.localeCompare(b.name) || a.type.localeCompare(b.type));
		const discover = batch => web('POST', `almpipelines/${PIPELINE}/DiscoverArtifacts`, { artifacts: batch.map(a => ({ sourceObjectId: a.source, targetObjectId: a.target, type: a.type })) });
		const take = (batch, found) => {
			for (const d of [].concat(found)) {
				const item = batch.find(a => a.target === d.targetArtifactObjectId);
				if (item) Object.assign(item, { rules: d.rulesData || [], categories: d.categories || [] });
			}
		};
		for (const it of items.filter(a => !a.source)) it.error = 'no source item in the previous stage';
		const ok = items.filter(a => a.source);
		for (let i = 0; i < ok.length; i += 25) {
			const batch = ok.slice(i, i + 25);
			try { take(batch, await discover(batch)); }
			catch {
				// One unreadable item fails the whole batch, so read them one at a time.
				for (const it of batch) {
					try { take([it], await discover([it])); }
					catch (e) { it.error = e.message.replace(/^POST \S+ -> /, 'could not read rules: '); }
				}
			}
		}
		for (const it of items) { it.rules ??= []; it.categories ??= []; }
		stages.push({ order: s.stageOrder, name, workspace: s.folder.displayName, items });
	}
	// Otherwise "nothing found" would read as "no problems".
	if (!stages.length) fail(`The pipeline has no ${stageFilter === 'all' ? 'stages to check' : stageFilter + ' stage'}.`);
	if (only !== undefined && !stages.some(s => s.items.length)) fail(`${only} is not in ${stages.map(s => s.name).join(' or ')}`);
	return stages;
}

const value = r => (r.NewValue?.Properties || []).map(p => r.CategoryName === 'ParameterRules' ? p.Value : `${p.Key}=${p.Value}`).join(', ');
const selector = r => {
	if (r.CategoryName !== 'DataSourceRules') return r.Selector;
	try { const s = JSON.parse(r.Selector); return `data source ${s.connectionDetails?.database || ''}@${s.connectionDetails?.server || s.connectionDetails?.path || '?'}`; } catch { return 'data source ' + r.SelectorDisplayValue; }
};

function problems(stage, item) {
	const out = item.error ? [item.error] : [];
	const has = sel => (item.categories.find(c => c.Name === 'ParameterRules')?.Items || []).some(i => i.Selector === sel);
	const { database, server } = environments[stage.name];
	if (databaseParam && item.type === 'dataset' && has(databaseParam)) {
		const rule = item.rules.find(r => r.Selector === databaseParam);
		if (!rule) out.push(`no ${databaseParam} rule`);
		else if (value(rule) !== database) out.push(`${databaseParam} is ${value(rule)}, expected ${database}`);
	}
	const serverRule = serverParam && item.rules.find(r => r.Selector === serverParam);
	if (serverRule && value(serverRule) !== server) out.push(server ? `${serverParam} is ${value(serverRule)}, expected ${server}` : `has a ${serverParam} rule`);
	if (server && !serverRule && item.type === 'dataset' && has(serverParam)) out.push(`no ${serverParam} rule`);
	if (OLD_SERVER) for (const r of item.rules) if (r.CategoryName === 'DataSourceRules' && JSON.stringify(r).includes(OLD_SERVER)) out.push(`data source rule uses the old server ${OLD_SERVER}`);
	return out;
}

function print(stages, onlyProblems) {
	let total = 0;
	for (const s of stages) {
		const rows = s.items.map(i => ({ i, p: problems(s, i) })).filter(x => !onlyProblems || x.p.length);
		console.log(`\n${s.name} (${s.workspace}): ${s.items.length} items${onlyProblems ? `, ${rows.length} with problems` : ''}`);
		for (const { i, p } of rows) {
			const rules = i.rules.map(r => `${selector(r)} = ${value(r)}`).join('; ') || 'no rules';
			console.log(`  ${(i.type === 'rdlreport' ? '[paginated] ' : '') + i.name}`.padEnd(52) + rules);
			for (const x of p) console.log(' '.repeat(6) + '! ' + x);
			total += p.length;
		}
	}
	if (onlyProblems) console.log(`\n${total ? total + ' problem(s)' : 'No problems.'}`);
	if (onlyProblems && total) process.exitCode = 1;
}

function checkStage(name) {
	need('ENVIRONMENTS');
	if (!STAGES.slice(1).includes(name)) fail(`Unknown stage "${name}". Options: ${STAGES.slice(1).join(', ')}`);
}

async function change(stageName, itemName, sel, newValue, yes) {
	const [stage] = await load(stageName, itemName);
	if (stage.items.length > 1) fail(`More than one item named ${itemName} in ${stageName}`);
	const [item] = stage.items;
	const before = item.rules;
	let after;
	if (newValue === undefined) {
		if (!before.some(r => r.Selector === sel)) fail(`${itemName} in ${stageName} has no ${sel} rule`);
		after = before.filter(r => r.Selector !== sel);
	} else {
		const offered = (item.categories.find(c => c.Name === 'ParameterRules')?.Items || []).some(i => i.Selector === sel);
		if (!offered) fail(`${itemName} has no parameter named ${sel}`);
		const existing = before.find(r => r.Selector === sel);
		const rule = { ObjectId: existing?.ObjectId || crypto.randomUUID(), Selector: sel, SelectorDisplayValue: sel, CategoryName: 'ParameterRules', NewValue: { Properties: [{ Key: 'value', Value: newValue }] } };
		after = existing ? before.map(r => r === existing ? rule : r) : [...before, rule];
	}
	console.log(`${itemName} in ${stageName}:`);
	console.log('  now:   ' + (before.map(r => `${selector(r)} = ${value(r)}`).join('; ') || 'no rules'));
	console.log('  after: ' + (after.map(r => `${selector(r)} = ${value(r)}`).join('; ') || 'no rules'));
	if (!yes) return console.log('Dry run. Add --yes to save.');
	const categories = [...new Set(after.map(r => r.CategoryName))].map(n => ({ Name: n, ValuesType: item.categories.find(c => c.Name === n)?.ValuesType ?? (n === 'ParameterRules' ? 2 : 1) }));
	await web('POST', `almpipelines/${PIPELINE}/stages/${stage.order}/configuration`, {
		artifactConfigurations: [{ artifactObjectId: item.target, artifactType: item.type, artifactConfigurationSetData: { RulesData: after, CategoriesInfo: categories } }],
	});
	const [check] = await load(stageName, itemName);
	const saved = check.items.find(i => i.target === item.target).rules;
	console.log('Saved. Now: ' + (saved.map(r => `${selector(r)} = ${value(r)}`).join('; ') || 'no rules'));
	if (environments[stageName].customer) console.log(`(${stageName} is a customer environment.)`);
}

const { values: { stage: stageFlag = 'all', only, yes }, positionals: [cmd, a1, a2, a3] } = readArgs({ stage: { type: 'string' }, only: { type: 'string' }, yes: { type: 'boolean' } });
const usage = () => console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 14).join('\n'));

if (cmd === 'list' || cmd === 'check') { if (stageFlag !== 'all') checkStage(stageFlag); await signIn(); print(await load(stageFlag, only), cmd === 'check'); }
else if (cmd === 'set' && a3?.includes('=')) { checkStage(a1); await signIn(); await change(a1, a2, a3.split('=')[0], a3.slice(a3.indexOf('=') + 1), yes); }
else if (cmd === 'delete' && a3) { checkStage(a1); await signIn(); await change(a1, a2, a3, undefined, yes); }
else usage();
