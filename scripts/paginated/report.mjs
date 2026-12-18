// Paginated report tool: compare local .rdl files with what is deployed, and deploy them.
//
//   relay rdl status [folder]                        read-only: local vs the customer environments for every report
//   relay rdl pull   <report> --env <env>            read-only: download the deployed .rdl to paginated-reports\<env>\
//   relay rdl diff   <report.rdl> --env <env>        read-only: show what a deploy would change
//   relay rdl deploy <report.rdl> --env <env>        dry run: validate and print the plan, changes nothing
//   relay rdl deploy <report.rdl> --env <env> --yes  UPLOADS to that environment
//   relay rdl render <report> --env <env> [--param name=value]...
//                                                    read-only: Power BI renders the deployed report to PDF
//
// <env> is one of the ENVIRONMENTS in .env. Reports whose names start with a client prefix in
// CLIENT_WORKSPACES go to that client's own workspaces; everything else goes to the env's pipeline
// workspace. Only deploy to a customer environment when explicitly asked.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

import { paginatedDir, imagesDir, rdlDir } from '../shared/paths.mjs';
import { environment, environments, need, serverOf, workspaceOf } from '../shared/config.mjs';
import { api, fail, renderPaginated, setAside, stamp, waitFor } from '../shared/powerbi.mjs';
import { normalized, otherDatabases, stripBom } from '../shared/rdl.mjs';
import { gitDiff } from '../shared/util.mjs';

// ---------------------------------------------------------------- targets

function target(reportName, env) {
	const e = environment(env);
	const { workspace, client, own, shared } = workspaceOf(reportName, env);
	return {
		env, client, shared,
		workspaceId: workspace,
		workspaceLabel: own ? `the ${client} ${env} workspace` : `the ${env} pipeline workspace`,
		database: e.database,
		customer: e.customer,
	};
}

// ---------------------------------------------------------------- Power BI API

const reportsIn = async t => (await api(`groups/${t.workspaceId}/reports`)).value;

// reports: the workspace's list, if the caller already has it.
async function findReport(t, name, reports) {
	const value = reports || await reportsIn(t);
	const matches = value.filter(r => r.name === name);
	if (matches.length > 1) fail(`More than one report named ${name} in ${t.workspaceLabel}`);
	return matches[0] || null;
}

async function downloadDeployed(t, name, reports) {
	const r = await findReport(t, name, reports);
	if (!r) return null;
	if (r.reportType !== 'PaginatedReport') fail(`${name} in ${t.workspaceLabel} is not a paginated report`);
	return { report: r, rdl: await api(`groups/${t.workspaceId}/reports/${r.id}/Export`, { raw: true }) };
}

async function dataSources(t, reportId) {
	return (await api(`groups/${t.workspaceId}/reports/${reportId}/datasources`)).value || [];
}

// ---------------------------------------------------------------- .rdl helpers

// Puts images back into an unpacked report (images:<file> placeholders), like Pack-RdlImages.ps1.
function packed(text) {
	return text.replace(/<ImageData>images:([^<]+)<\/ImageData>/g, (m, file) => {
		const p = path.join(imagesDir, file);
		if (!fs.existsSync(p)) fail('Image for unpacked report not found: ' + p);
		const b64 = fs.readFileSync(p).toString('base64');
		return '<ImageData>' + b64.match(/.{1,1000}/g).join('\r\n') + '</ImageData>';
	});
}

// For comparing, normalized() (rdl.mjs): images become [image <hash>] whether packed or unpacked, and
// Report Builder's save timestamp and the connection string's database are ignored.

function reportNameOf(file) { return path.basename(file).replace(/\.rdl$/i, ''); }

function readLocal(file) {
	const p = path.resolve(file);
	if (!fs.existsSync(p)) fail('File not found: ' + p);
	return { path: p, name: reportNameOf(p), text: stripBom(fs.readFileSync(p, 'utf8')) };
}

function subreportNames(text) {
	return [...new Set([...text.matchAll(/<ReportName>([^<]+)<\/ReportName>/g)].map(m => m[1]))];
}

function diffText(deployed, local, deployedLabel, localLabel) {
	return gitDiff({ 'report.rdl': deployed }, { 'report.rdl': local }, '--no-color', '-U3')
		.replace(/^diff --git.*\n|^index .*\n/gm, '').replace(/^--- .*$/m, `--- deployed (${deployedLabel})`).replace(/^\+\+\+ .*$/m, `+++ local (${localLabel})`);
}

function diffCount(deployed, local) {
	const out = gitDiff({ 'report.rdl': deployed }, { 'report.rdl': local }, '--numstat', '--text');
	const [added, removed] = out ? out.split(/\s+/).map(Number) : [0, 0];
	return { added, removed };
}

function validate(file) {
	const ps = process.platform === 'win32' ? 'powershell' : 'pwsh';
	const r = spawnSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(import.meta.dirname, 'Test-Rdl.ps1'), '-Path', file], { encoding: 'utf8' });
	if (r.error) return { ok: false, output: `Could not run ${ps} to validate the report (${r.error.code}).${ps === 'pwsh' ? ' Install PowerShell: brew install powershell' : ''}` };
	return { ok: r.status === 0 && /^PASS/m.test(r.stdout), output: (r.stdout + r.stderr).trim() };
}

// ---------------------------------------------------------------- commands

async function cmdPull(arg, env) {
	const name = reportNameOf(arg);
	const t = target(name, env);
	const got = await downloadDeployed(t, name);
	if (!got) fail(`${name} is not deployed in ${t.workspaceLabel}`);
	const out = path.join(paginatedDir, env, name + '.rdl');
	fs.mkdirSync(path.dirname(out), { recursive: true });
	if (fs.existsSync(out) && !fs.readFileSync(out).equals(got.rdl)) setAside(out);
	fs.writeFileSync(out, got.rdl);
	console.log(`Downloaded ${name} from ${t.workspaceLabel} (report ${got.report.id})\n  -> ${out}`);
}

async function cmdDiff(file, env) {
	const local = readLocal(file);
	const t = target(local.name, env);
	const got = await downloadDeployed(t, local.name);
	if (!got) { console.log(`${local.name} is not deployed in ${t.workspaceLabel} - a deploy would create it.`); return; }
	const d = diffText(normalized(got.rdl.toString('utf8')), normalized(local.text), `${env}/${local.name}.rdl`, `${local.name}.rdl`);
	console.log(d.trim() ? d : `No differences: local ${local.name}.rdl matches ${t.workspaceLabel}.`);
}

async function cmdStatus(folder) {
	need('ENVIRONMENTS');
	const dir = path.resolve(folder || rdlDir);
	if (!fs.existsSync(dir)) fail('Folder not found: ' + dir);
	const files = fs.readdirSync(dir).filter(f => /\.rdl$/i.test(f)).sort();
	const envs = Object.keys(environments).filter(e => environments[e].customer);
	const lists = {}; // by workspace
	console.log(`Local folder: ${dir}\n`);
	console.log('report'.padEnd(48) + envs.map(e => e.padEnd(26)).join(''));
	for (const f of files) {
		const local = readLocal(path.join(dir, f));
		const cells = [];
		for (const env of envs) {
			const t = target(local.name, env);
			const got = await downloadDeployed(t, local.name, lists[t.workspaceId] ??= await reportsIn(t));
			if (!got) { cells.push('not deployed'); continue; }
			const s = diffCount(normalized(got.rdl.toString('utf8')), normalized(local.text));
			cells.push(s.added + s.removed === 0 ? 'same' : `differs (+${s.added} -${s.removed})`);
		}
		console.log(local.name.padEnd(48) + cells.map(c => c.padEnd(26)).join(''));
	}
	console.log('\n+/- = lines added/removed in the local file compared with the deployed one.');
}

async function cmdDeploy(file, env, yes) {
	const local = readLocal(file);
	const t = target(local.name, env), SERVER = serverOf(env);
	console.log(`Report:      ${local.name}`);
	console.log(`Target:      ${t.workspaceLabel} (${t.workspaceId})${t.customer ? '  <-- CUSTOMER ENVIRONMENT' : ''}`);
	console.log(`Database:    ${SERVER} / ${t.database}`);

	if (t.shared) fail(`${local.name} is ${t.client}'s report, but CLIENT_WORKSPACES has no ${env} workspace for ${t.client}. Deploying would put it in a workspace every customer uses.`);

	const others = otherDatabases(local.text, Object.values(environments).map(e => e.database));
	if (others.length) fail(`${local.name} also reads ${others.join(', ')}, which is not an ENVIRONMENTS database. Deploying points every connection at ${t.database}, so this report can't be deployed with relay.`);

	// The uploaded copy: images packed, and every connection string pointed at the target database.
	let upload = packed(local.text).replace(/(<ConnectString>[^<]*Initial Catalog=)[^;<]*/g, `$1${t.database}`);
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdldeploy-'));
	process.on('exit', () => fs.rmSync(tmpDir, { recursive: true, force: true })); // also when fail() ends the run
	const tmp = path.join(tmpDir, local.name + '.rdl');
	fs.writeFileSync(tmp, '\uFEFF' + upload);

	const v = validate(tmp);
	console.log(`Validation:  ${v.ok ? v.output : 'FAIL'}`);
	if (!v.ok) { console.log(v.output); fail('Not deploying a report that fails validation.'); }

	const missingSubs = [];
	for (const s of subreportNames(upload)) if (!(await findReport(t, s))) missingSubs.push(s);
	if (missingSubs.length) console.log(`WARNING:     subreport(s) not in ${t.workspaceLabel}: ${missingSubs.join(', ')} - deploy those too.`);

	const existing = await downloadDeployed(t, local.name);
	if (existing) {
		const s = diffCount(normalized(existing.rdl.toString('utf8')), normalized(local.text));
		console.log(`Action:      OVERWRITE existing report ${existing.report.id} (same ID, so links to it are unchanged)`);
		console.log(`Changes:     +${s.added} -${s.removed} lines vs deployed  (run "diff" to see them)`);
		if (s.added + s.removed === 0) { console.log('\nNothing to deploy: local matches deployed.'); return; }
	} else {
		console.log('Action:      CREATE new report');
	}

	if (!yes) { console.log('\nDry run only - nothing was uploaded. Re-run with --yes to deploy.'); return; }

	// Back up what is deployed now, so it can be restored.
	if (existing) {
		const backup = path.join(paginatedDir, env, 'backups', `${local.name}_${stamp()}.rdl`);
		fs.mkdirSync(path.dirname(backup), { recursive: true });
		fs.writeFileSync(backup, existing.rdl);
		console.log(`\nBackup:      ${backup}`);
	}

	const form = new FormData();
	form.append('file', new Blob([fs.readFileSync(tmp)], { type: 'application/octet-stream' }), local.name + '.rdl');
	const conflict = existing ? 'Overwrite' : 'Abort';
	const imp = await api(`groups/${t.workspaceId}/imports?datasetDisplayName=${encodeURIComponent(local.name + '.rdl')}&nameConflict=${conflict}`, { method: 'POST', body: form });
	process.stdout.write(`Uploading:   import ${imp.id} `);
	const state = await waitFor('The upload', () => api(`groups/${t.workspaceId}/imports/${imp.id}`), s => s.importState !== 'Publishing', { every: 2, minutes: 10, tick: () => process.stdout.write('.') });
	console.log(' ' + state.importState);
	if (state.importState !== 'Succeeded') fail('Import did not succeed: ' + JSON.stringify(state.error || state));

	const deployed = await findReport(t, local.name);
	if (existing && deployed.id !== existing.report.id) console.log(`WARNING:     report ID changed ${existing.report.id} -> ${deployed.id}; links to it must be updated.`);

	// Make sure it reads from the right database through the gateway.
	let ds = await dataSources(t, deployed.id);
	const wrong = ds.filter(d => d.datasourceType === 'Sql' && (d.connectionDetails?.server !== SERVER || d.connectionDetails?.database !== t.database));
	if (wrong.length) {
		console.log(`Fixing:      data source(s) ${wrong.map(d => d.name).join(', ')} -> ${t.database}`);
		await api(`groups/${t.workspaceId}/reports/${deployed.id}/Default.UpdateDatasources`, {
			method: 'POST', body: { updateDetails: wrong.map(d => ({ datasourceName: d.name, connectionDetails: { server: SERVER, database: t.database } })) },
		});
		ds = await dataSources(t, deployed.id);
	}
	for (const d of ds) console.log(`Data source: ${d.name}: ${d.connectionDetails?.server}/${d.connectionDetails?.database} gateway=${d.gatewayId ? 'bound' : process.env.GATEWAY_ID ? 'NOT BOUND' : 'none'}`);
	if (process.env.GATEWAY_ID && ds.some(d => !d.gatewayId)) console.log('WARNING:     a data source is not bound to the gateway - the report will fail until it is.');

	console.log(`\nDeployed ${local.name} to ${t.workspaceLabel} (report ${deployed.id}).`);
	if (!existing && process.env.NEW_REPORT_NOTE) {
		const fill = { id: deployed.id, name: local.name, database: t.database };
		console.log('\n' + process.env.NEW_REPORT_NOTE.replace(/\{(id|name|database)\}/g, (m, k) => fill[k]));
	}
}

// Read-only: Power BI renders the deployed report (through the gateway) to a PDF in paginated-reports\<env>\previews\.
async function cmdRender(arg, env, params) {
	const name = reportNameOf(arg);
	const t = target(name, env);
	const r = await findReport(t, name);
	if (!r) fail(`${name} is not deployed in ${t.workspaceLabel}`);
	process.stdout.write(`Rendering ${name} in ${t.workspaceLabel} `);
	const pdf = await renderPaginated(t.workspaceId, r.id, Object.entries(params).flatMap(([k, vs]) => vs.map(v => ({ name: k, value: v }))), () => process.stdout.write('.'));
	console.log(' done');
	const out = path.join(paginatedDir, env, 'previews', `${name}_powerbi_${env}_${stamp()}.pdf`);
	fs.mkdirSync(path.dirname(out), { recursive: true });
	fs.writeFileSync(out, pdf);
	console.log(`PDF: ${out}`);
}

// ---------------------------------------------------------------- main

const [cmd, arg, ...rest] = process.argv.slice(2);
let env, yes = false;
const params = {};
for (let i = 0; i < rest.length; i++) {
	if (rest[i] === '--env') env = rest[++i];
	else if (rest[i] === '--yes') yes = true;
	else if (rest[i] === '--param') {
		const kv = rest[++i] || '', eq = kv.indexOf('=');
		if (eq < 1) fail('--param needs name=value');
		(params[kv.slice(0, eq)] ||= []).push(kv.slice(eq + 1));
	}
	else fail('Unknown argument: ' + rest[i]);
}
const needEnv = () => env || fail(`--env is required (${Object.keys(environments).join(', ')})`);
try {
	if (cmd === 'status') await cmdStatus(arg);
	else if (cmd === 'pull' && arg) await cmdPull(arg, needEnv());
	else if (cmd === 'diff' && arg) await cmdDiff(arg, needEnv());
	else if (cmd === 'deploy' && arg) await cmdDeploy(arg, needEnv(), yes);
	else if (cmd === 'render' && arg) await cmdRender(arg, needEnv(), params);
	else {
		console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(0, 13).join('\n'));
		process.exit(2);
	}
} catch (e) {
	fail(e.message);
}
