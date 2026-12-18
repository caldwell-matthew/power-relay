// node --test. Runs the command on a small model in a temporary folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ORDERS = 'table Orders\n\tcolumn OrderDate\n\t\tdataType: dateTime\n\n\t\tannotation UnderlyingDateTimeDataType = Date\n\n\tpartition Orders = m\n\t\tsource = x\n';
const calendar = (kind, source) => `table DateTable\n\tcolumn Date\n\t\tdataType: dateTime\n\n\tpartition DateTable = ${kind}\n\t\tmode: import\n\t\tsource =\n\t\t\t\t${source}\n`;
const rel = (id, from) => `relationship ${id}\n\tfromColumn: ${from}\n\ttoColumn: DateTable.Date\n`;
const SLICER = JSON.stringify({ visual: { visualType: 'slicer', query: { queryState: { Values: { projections: [{ field: { Column: { Expression: { SourceRef: { Entity: 'Orders' } }, Property: 'OrderDate' } } }] } } } } });

function run(t, { dateTable, rels, slicer }) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	// Copies of the scripts, so your own settings aren't used.
	for (const f of ['shared/config.mjs', 'shared/paths.mjs', 'shared/powerbi.mjs', 'shared/util.mjs', 'powerbi/fix-date-slicers.mjs']) {
		fs.mkdirSync(path.dirname(path.join(dir, 'scripts', f)), { recursive: true });
		fs.copyFileSync(path.join(import.meta.dirname, '..', f), path.join(dir, 'scripts', f));
	}
	const copy = path.join(dir, 'files/visual-reports/dev/R'), def = path.join(copy, 'R.SemanticModel/definition');
	const files = { [path.join(copy, 'source.json')]: '{}', [path.join(def, 'model.tmdl')]: 'model Model\n\nref table Orders\n', [path.join(def, 'tables/Orders.tmdl')]: ORDERS };
	if (dateTable) files[path.join(def, 'tables/DateTable.tmdl')] = dateTable;
	if (rels) files[path.join(def, 'relationships.tmdl')] = rels;
	files[path.join(copy, 'R.Report/definition/pages/p/visuals/v/visual.json')] = slicer ? SLICER : '{}';
	for (const [f, s] of Object.entries(files)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); }
	const env = { ...process.env, POWERRELAY_FILES: path.join(dir, 'files'), ENVIRONMENTS: '{"dev":{"workspace":"w","database":"d","customer":false}}' };
	delete env.POWERRELAY_PROFILE;
	const r = spawnSync(process.execPath, [path.join(dir, 'scripts/powerbi/fix-date-slicers.mjs'), 'R'], { encoding: 'utf8', env });
	const read = f => fs.existsSync(path.join(def, f)) ? fs.readFileSync(path.join(def, f), 'utf8') : undefined;
	return { ...r, dateTable: read('tables/DateTable.tmdl'), rels: read('relationships.tmdl'), slicer: fs.readFileSync(path.join(copy, 'R.Report/definition/pages/p/visuals/v/visual.json'), 'utf8') };
}

test('a slicer moves to a new calendar table', t => {
	const r = run(t, { slicer: true });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.dateTable, /MIN \( 'Orders'\[OrderDate\] \)/);
	assert.match(r.rels, /fromColumn: Orders\.OrderDate\n\ttoColumn: DateTable\.Date/);
	assert.match(r.slicer, /"queryRef": "DateTable\.Date"/);
});

test('its own calendar gets the current formula', t => {
	assert.match(run(t, { dateTable: calendar('calculated', 'CALENDAR ( 1, 2 )'), rels: rel('r1', 'Orders.OrderDate') }).dateTable, /MIN \( 'Orders'\[OrderDate\] \)/);
});

for (const [what, dateTable, rels] of [
	['that loads its data', calendar('m', 'Sql.Database("s", "d")'), rel('r1', 'Orders.OrderDate')],
	['shared by two tables', calendar('calculated', 'CALENDAR ( 1, 2 )'), rel('r1', 'Orders.OrderDate') + '\n' + rel('r2', 'Invoices.InvDate')],
]) test(`a DateTable ${what} is never changed`, t => {
	assert.equal(run(t, { dateTable, rels }).dateTable, dateTable);
	const r = run(t, { dateTable, rels, slicer: true });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /by hand \(nothing was changed\)/);
	assert.deepEqual([r.dateTable, r.slicer], [dateTable, SLICER]);
});
