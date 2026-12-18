// Deploys Power BI reports along the Deployment Pipeline, then checks them where they landed.
//
//   relay deploy <report ...> --from dev --to test [--yes] [--note "..."]
//   relay check  <report ...> --env test [--refresh]
//   (instead of naming reports, --list <file> reads them from a file, one per line)
//
// deploy is a dry run unless --yes: it lists each report and its dataset with the item each will
// overwrite in the next stage, and the other reports that use those datasets. It deploys only the
// reports named (with their datasets), only to the next stage, and only over items that are already
// paired there, so report IDs and links to them stay the same. It refuses dev-only reports
// (DEV_ONLY_REPORTS in .env). After deploying it runs check with --refresh. Review the change first
// with relay review.
//
// check reads, for each report's dataset in that environment: the DATABASE_PARAMETER / SERVER_PARAMETER
// parameters (set by the deployment rules), the data source (database and server) and its gateway
// binding, and the owner. --refresh also refreshes the dataset, which rebuilds calculated tables.

import { databaseParam, devOnly as DEV_ONLY, environment, environments, need, serverOf, serverParam } from '../shared/config.mjs';
import { api, fail, powerBiReports, refresh as refreshDataset, waitFor } from '../shared/powerbi.mjs';
import { inParallel, readArgs } from '../shared/util.mjs';

const ORDER = Object.fromEntries(Object.keys(environments).map((name, i) => [name, i]));

async function check(names, env, refresh) {
	if (!names.length) fail('Name the reports to check.');
	const { database } = environment(env), server = serverOf(env);
	const reports = await powerBiReports(env);
	const rows = [], refreshes = {}; // by dataset: reports can share one, and Power BI refuses a second refresh while one runs
	await inParallel(names, async name => {
		const r = reports.find(x => x.name === name);
		if (!r) return rows.push({ name, problems: [`not in ${env}`] });
		const problems = [], notes = [];
		const ws = r.ws, ds = r.datasetId;
		// One report that can't be read is listed as a problem; the others are still checked.
		try {
			const params = Object.fromEntries(((await api(`groups/${ws}/datasets/${ds}/parameters`)).value || []).map(p => [p.name, p.currentValue]));
			if (databaseParam in params && params[databaseParam] !== database) problems.push(`${databaseParam} is ${params[databaseParam]}, expected ${database}`);
			if (serverParam in params && params[serverParam] !== server) problems.push(`${serverParam} is ${params[serverParam]}`);
			for (const s of (await api(`groups/${ws}/datasets/${ds}/datasources`)).value || []) {
				const c = s.connectionDetails || {};
				if (c.server && c.server !== server) problems.push(`data source server is ${c.server}`);
				if (c.database && c.database !== database) problems.push(`data source database is ${c.database}`);
				if (process.env.GATEWAY_ID && !s.gatewayId) problems.push('data source not bound to the gateway');
			}
			notes.push(`owner ${r.dataset?.configuredBy || '?'}`);
			if (refresh) await (refreshes[ds] ??= refreshDataset(ws, ds));
		} catch (e) { problems.push(e.message); }
		rows.push({ name: r.name, problems, notes });
		console.log(`  ${problems.length ? '!' : 'ok'} ${r.name}${problems.length ? ': ' + problems.join('; ') : ''}`);
	});
	const bad = rows.filter(r => r.problems.length);
	const owners = [...new Set(rows.flatMap(r => r.notes || []).filter(n => n.startsWith('owner ')))];
	console.log(`\n${env}: ${rows.length - bad.length} of ${rows.length} OK${refresh ? ' (refreshed)' : ''}. Dataset owners: ${owners.map(o => o.slice(6)).join(', ')}`);
	for (const r of bad) console.log(`  ! ${r.name}: ${r.problems.join('; ')}`);
	return bad.length;
}

async function deploy(names, from, to, yes, note) {
	environment(from);
	const { customer } = environment(to), PIPELINE = need('PIPELINE_ID');
	if (ORDER[to] !== ORDER[from] + 1) fail(`The pipeline deploys one stage at a time; after ${from} comes ${Object.keys(ORDER)[ORDER[from] + 1] || 'nothing'}.`);
	const devOnly = names.filter(n => DEV_ONLY.includes(n));
	if (devOnly.length) fail(`${devOnly.join(', ')} ${devOnly.length > 1 ? 'are' : 'is'} dev-only and never deployed.`);
	if (!names.length) fail('Name the reports to deploy.');

	const stage = await api(`pipelines/${PIPELINE}/stages/${ORDER[from]}/artifacts`);
	const [sourceReports, targetReports] = await Promise.all([powerBiReports(from), powerBiReports(to)]);
	const plan = { reports: [], datasets: [] };
	const problems = [];
	for (const n of names) {
		const r = sourceReports.find(x => x.name === n);
		if (!r) { problems.push(`${n} is not in ${from}`); continue; }
		const ra = stage.reports.find(a => a.artifactId === r.id);
		const da = stage.datasets.find(a => a.artifactId === r.datasetId);
		if (!ra?.targetArtifactId) problems.push(`${n}: the report has no paired item in ${to}, so a deploy would create a new one (new ID, so links to it would need updating)`);
		if (!da?.targetArtifactId) problems.push(`${n}: its dataset has no paired item in ${to}`);
		plan.reports.push({ name: n, sourceId: r.id, targetId: ra?.targetArtifactId });
		if (da && !plan.datasets.some(d => d.sourceId === da.artifactId)) plan.datasets.push({ name: da.artifactDisplayName, sourceId: da.artifactId, targetId: da.targetArtifactId });
	}
	console.log(`Deploy ${from} -> ${to}: ${plan.reports.length} report(s) and ${plan.datasets.length} dataset(s), overwriting the paired items in ${to}:`);
	for (const r of plan.reports) console.log(`  ${r.name.padEnd(40)} report ${r.sourceId.slice(0, 8)} -> ${(r.targetId || 'NEW').slice(0, 8)}`);
	for (const d of plan.datasets) {
		console.log(`  ${d.name.padEnd(40)} dataset ${d.sourceId.slice(0, 8)} -> ${(d.targetId || 'NEW').slice(0, 8)}`);
		const others = targetReports.filter(r => d.targetId && r.datasetId === d.targetId && !plan.reports.some(p => p.targetId === r.id)).map(r => r.name);
		if (others.length) console.log(`    also used in ${to} by: ${others.join(', ')}`);
	}
	if (problems.length) fail('Not deploying:\n  ' + problems.join('\n  '));
	if (customer) console.log(`\n${to} is a customer environment.`);
	if (!yes) return console.log('\nDry run. Add --yes to deploy.');

	const op = await api(`pipelines/${PIPELINE}/deploy`, {
		method: 'POST',
		body: {
			sourceStageOrder: ORDER[from],
			datasets: plan.datasets.map(d => ({ sourceId: d.sourceId })),
			reports: plan.reports.map(r => ({ sourceId: r.sourceId })),
			options: { allowOverwriteArtifact: true, allowCreateArtifact: false },
			note: note || `Deployed by relay: ${names.length} report(s)`,
		},
	});
	process.stdout.write(`\nDeploying (operation ${op.id}) `);
	const state = await waitFor('The deploy', () => api(`pipelines/${PIPELINE}/operations/${op.id}`), s => ['Succeeded', 'Failed'].includes(s.status), { minutes: 60, tick: () => process.stdout.write('.') })
		.catch(e => fail(`\n${e.message}\nWhen it has finished, run: relay check ${names.map(n => JSON.stringify(n)).join(' ')} --env ${to} --refresh`));
	console.log(' ' + state.status);
	if (state.status !== 'Succeeded') fail(JSON.stringify(state.error || state, null, 1).slice(0, 2000));
	console.log(`\nChecking ${to} and refreshing each dataset:`);
	const bad = await check(names, to, true);
	if (bad) process.exitCode = 1;
}

const str = { type: 'string' }, bool = { type: 'boolean' };
const { values: { from, to, env, note, list, yes, refresh }, positionals: [cmd, ...named] } = readArgs({ from: str, to: str, env: str, note: str, list: str, yes: bool, refresh: bool });
// --list <file>: report names, one per line, in addition to any named.
const names = [...new Set([...named, ...(list ? (await import('fs')).readFileSync(list, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean) : [])])];
if (cmd === 'deploy') await deploy(names, from, to, yes, note);
else if (cmd === 'check') { if (!env) fail('check needs --env'); process.exitCode = (await check(names, env, refresh)) ? 1 : 0; }
else console.log((await import('fs')).readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 16).join('\n'));
