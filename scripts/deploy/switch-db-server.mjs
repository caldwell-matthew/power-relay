// Moves every paginated report and dataset in a workspace from the old DB address (OLD_DB_SERVER in .env)
// to the new one (the environment's "server", or DB_SERVER), rebinds it to the gateway connection for
// the new address, and refreshes the datasets and waits for them.
//
//   relay switch-db <workspace name or id> [--yes] [--take-over] [--no-refresh] [--only <report or dataset name>]
//
// Without --yes it only prints what it would change. Datasets owned by someone other than the
// service principal are skipped unless --take-over is given (that makes the service principal the owner).
// The gateway connections for the new address must exist first, with the service principal added as a user.

import { clientWorkspaces, environments, need, serverParam } from '../shared/config.mjs';
import { api as powerbi, refresh } from '../shared/powerbi.mjs';
import { readArgs } from '../shared/util.mjs';

const bool = { type: 'boolean' };
const { values: { only: ONLY, yes: YES, 'take-over': TAKE_OVER, 'no-refresh': NO_REFRESH }, positionals: [ws, extra] } = readArgs({ only: { type: 'string' }, yes: bool, 'take-over': bool, 'no-refresh': bool });
const picked = name => ONLY === undefined || name === ONLY;
if (!ws || extra) { console.log('usage: relay switch-db <workspace name or id> [--yes] [--take-over] [--no-refresh] [--only <name>]'); process.exit(1); }

const OLD = need('OLD_DB_SERVER'), GATEWAY = need('GATEWAY_ID');
const api = (method, url, body) => powerbi(url, { method, body });

const group = (await api('GET', 'groups')).value.find(g => g.id === ws || g.name === ws);
if (!group) throw new Error('workspace not found: ' + ws);
const G = `groups/${group.id}`;
const envName = Object.keys(environments).find(n => environments[n].workspace === group.id || Object.values(clientWorkspaces).some(w => w[n] === group.id));
const NEW = environments[envName]?.server || need('DB_SERVER');
console.log(`${YES ? 'SWITCHING' : 'DRY RUN'}: ${group.name}  ${OLD} -> ${NEW}\n`);

// Gateway connections for the new address, by database.
const gwSources = (await api('GET', `gateways/${GATEWAY}/datasources`)).value
	.map(d => ({ id: d.id, ...JSON.parse(d.connectionDetails) }))
	.filter(d => d.server?.toLowerCase() === NEW.toLowerCase());
const gwFor = db => gwSources.find(d => d.database?.toLowerCase() === db?.toLowerCase());
console.log('Gateway connections for the new address:', gwSources.map(d => d.database).join(', ') || 'NONE');

const datasets = (await api('GET', `${G}/datasets`)).value; // configuredBy for the service principal shows as its id
const problems = [], refreshes = [];

// Paginated reports
const reports = (await api('GET', `${G}/reports`)).value.filter(r => r.reportType === 'PaginatedReport');
if (![...reports, ...datasets].some(x => picked(x.name))) problems.push(ONLY === undefined ? 'no paginated reports or datasets in this workspace' : `no paginated report or dataset named "${ONLY}"`);
// One item that can't be read or changed is listed as a problem; the others are still done.
for (const r of reports.filter(r => picked(r.name))) try {
	const ds = (await api('GET', `${G}/reports/${r.id}/datasources`)).value || [];
	// Also picks up reports already moved to the new address that didn't get bound.
	const old = ds.filter(d => d.connectionDetails?.server === OLD || (d.connectionDetails?.server === NEW && !d.gatewayId));
	if (!old.length) continue;
	const dbs = [...new Set(old.map(d => d.connectionDetails.database))];
	const missing = dbs.filter(db => !gwFor(db));
	console.log(`report  ${r.name}  [${dbs.join(', ')}]${missing.length ? '  NO GATEWAY CONNECTION for ' + missing.join(', ') : ''}`);
	if (!YES) continue;
	if (missing.length) { problems.push(`report ${r.name}: skipped, no gateway connection for ${missing.join(', ')}`); continue; }
	if (TAKE_OVER) await api('POST', `${G}/reports/${r.id}/Default.TakeOver`);
	const moving = old.filter(d => d.connectionDetails.server === OLD);
	if (moving.length) await api('POST', `${G}/reports/${r.id}/Default.UpdateDatasources`, {
		updateDetails: moving.map(d => ({ datasourceName: d.name, connectionDetails: { server: NEW, database: d.connectionDetails.database } })),
	});
	// Paginated reports don't rebind on their own after a data source change.
	await api('POST', `${G}/reports/${r.id}/Default.BindToGateway`, {
		gatewayObjectId: GATEWAY,
		datasourceObjectIds: dbs.map(db => gwFor(db).id),
		bindDetails: old.map(d => ({ dataSourceName: d.name, dataSourceObjectId: gwFor(d.connectionDetails.database).id })),
	});
	const after = (await api('GET', `${G}/reports/${r.id}/datasources`)).value || [];
	const unbound = after.filter(d => !d.gatewayId).map(d => d.name);
	if (unbound.length) problems.push(`report ${r.name}: not bound to the gateway (${unbound.join(', ')})`);
} catch (e) { problems.push(`report ${r.name}: ${e.message}`); }

// Datasets (server comes from the SERVER_PARAMETER parameter; some read several databases)
for (const s of datasets.filter(s => picked(s.name))) try {
	const params = (await api('GET', `${G}/datasets/${s.id}/parameters`)).value || [];
	const server = params.find(x => x.name === serverParam)?.currentValue;
	if (server !== OLD && server !== NEW) {
		// Not switched here, but say so if it does read the old address.
		try {
			const sources = (await api('GET', `${G}/datasets/${s.id}/datasources`)).value || [];
			if (sources.some(d => d.connectionDetails?.server === OLD)) problems.push(`dataset ${s.name}: reads ${OLD} but its server isn't set by ${serverParam ? `the ${serverParam} parameter` : 'a parameter relay knows (SERVER_PARAMETER is not set)'}, so change it by hand`);
		} catch (e) { problems.push(`dataset ${s.name}: could not check its data source: ${e.message}`); }
		continue;
	}
	const sql = ((await api('GET', `${G}/datasets/${s.id}/datasources`)).value || []).filter(d => d.datasourceType === 'Sql');
	const switching = server === OLD;
	if (!switching && sql.every(d => d.gatewayId)) continue; // already done
	const dbs = [...new Set(sql.map(d => d.connectionDetails.database))];
	const missing = dbs.filter(db => !gwFor(db));
	const own = /^[0-9a-f-]{36}$/i.test(s.configuredBy || '');
	const note = [!switching && 'already switched, binding only', missing.length && `NO GATEWAY CONNECTION for ${missing.join(', ')}`, !own && `owned by ${s.configuredBy}${TAKE_OVER ? ' (will take over)' : ' (skipped, needs --take-over)'}`].filter(Boolean).join('  ');
	console.log(`dataset ${s.name}  [${dbs.join(', ')}]${note ? '  ' + note : ''}`);
	if (!YES) continue;
	if (!own && !TAKE_OVER) { problems.push(`dataset ${s.name}: skipped, owned by ${s.configuredBy}`); continue; }
	if (missing.length) { problems.push(`dataset ${s.name}: skipped, no gateway connection for ${missing.join(', ')}`); continue; }
	if (!own) await api('POST', `${G}/datasets/${s.id}/Default.TakeOver`);
	if (switching) await api('POST', `${G}/datasets/${s.id}/Default.UpdateParameters`, { updateDetails: [{ name: serverParam, newValue: NEW }] });
	await api('POST', `${G}/datasets/${s.id}/Default.BindToGateway`, { gatewayObjectId: GATEWAY, datasourceObjectIds: dbs.map(db => gwFor(db).id) });
	if (!NO_REFRESH && s.isRefreshable) refreshes.push(refresh(group.id, s.id).catch(e => problems.push(`dataset ${s.name}: switched, but ${e.message}`)));
} catch (e) { problems.push(`dataset ${s.name}: ${e.message}`); }

if (refreshes.length) console.log(`\nWaiting for ${refreshes.length} dataset refresh(es)...`);
await Promise.all(refreshes);

console.log(problems.length ? `\nPROBLEMS (${problems.length}):\n  ` + problems.join('\n  ') : YES ? '\nDone, no problems.' : '\nDry run only. Add --yes to switch.');
if (problems.length) process.exitCode = 1;
