// Local preview of a paginated report: renders it to PDF on this machine with real data.
//
//   relay preview <report.rdl> [--db <env>] [--param name=value]... [--png]
//
// Read-only: RdlPreview.exe runs each of the report's queries inside a transaction that is
// always rolled back. Nothing is uploaded to Power BI. Output goes to paginated-reports\<env>\previews\.
// --db is one of the ENVIRONMENTS in .env (default: the first); the credentials are DB_CONNECTION.

import { spawnSync } from 'child_process';
import path from 'path';
import { previewExe, imagesDir, paginatedDir } from '../shared/paths.mjs';
import { environment, environments, previewConnection } from '../shared/config.mjs';
import { stamp } from '../shared/powerbi.mjs';

const args = process.argv.slice(2);
if (!args.length || args[0].startsWith('--')) {
	console.error('Usage: relay preview <report.rdl> [--db <env>] [--param name=value]... [--png]');
	process.exit(2);
}
const rdl = path.resolve(args[0]);
let db = Object.keys(environments)[0];
const passThrough = [];
for (let i = 1; i < args.length; i++) {
	if (args[i] === '--db') db = args[++i];
	else if (args[i] === '--param') passThrough.push('--param', args[++i]);
	else if (args[i] === '--png') passThrough.push('--png');
	else { console.error('Unknown argument: ' + args[i]); process.exit(2); }
}
const conn = previewConnection(db);

const out = path.join(paginatedDir, db, 'previews', `${path.basename(rdl, '.rdl')}_${db}_${stamp()}.pdf`);

console.log(`Database: ${environment(db).database} (read-only)`);
const result = spawnSync(previewExe, [rdl, '--out', out, '--images', imagesDir, ...passThrough], {
	stdio: 'inherit',
	env: { ...process.env, RDLPREVIEW_CONN: conn },
});
if (result.error) console.error(`ERROR: could not run ${previewExe} (${result.error.code}). It needs Windows: build it there with build.cmd. Elsewhere, relay rdl render shows a deployed report.`);
process.exit(result.status ?? 1);
