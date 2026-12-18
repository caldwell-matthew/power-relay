// Builds a pull-request style review of what deploying Power BI reports from one environment to the next
// would change: a summary, the line-by-line diff of the semantic model and the visuals, and the rendered
// report before and after. Read-only (renders run on capacity).
//
//   relay review [report ...] [--from dev] [--to test] [--as-base <org>] [--as-head <org>] [--as <org>]
//                [--no-render] [--images-from <review folder> [--rerender base|head]]
//                [--title "..."] [--note "..."]
//   relay review --rdl <file.rdl|folder ...> --to <env> [--db <env>] [--param name=value]...      (local files)
//   relay review --rdl [report ...] --from <env> --to <env> [--param name=value]...      (deployed to deployed)
//
// With no reports named, it reviews every report in --from that differs from --to, except the dev-only
// ones (DEV_ONLY_REPORTS in .env), which are never deployed onward. --from and --to default to the first
// two ENVIRONMENTS. Renders go through row-level security as one org per side, because each environment
// has its own orgs: by default its "org" in ENVIRONMENTS; one without it needs --as-base or --as-head.
// Charts differ between the sides for that reason alone. Writes visual-reports\<to>\reviews\<from>-to-<to>_<time>\
// with index.html (open it in a browser, or publish it), review.json and images\.
// --rdl reviews paginated reports instead (into paginated-reports\<to>\reviews\): what deploying local .rdl files (or the --from environment's
// reports) would change in --to. The summary lists data sources, datasets (SQL, query parameters, fields),
// parameters, embedded images and layout items; images are compared by hash, and the database name in
// connection strings is ignored (deploys set it per environment). Before is Power BI's render of the
// report deployed in --to; after is a local RdlPreview.exe render against --db (default: the --to
// environment's database, read-only) or Power BI's render in --from. --param values go to both renders;
// otherwise each report's default parameter values are used.
// Page images need pypdfium2 and Pillow: python -m pip install pypdfium2 pillow (or set PDF_LIBS to a
// folder they were installed into with pip --target).

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';

import { imagesDir, paginatedDir, previewExe, visualDir } from '../shared/paths.mjs';
import { clientWorkspaces, databaseParam, devOnly, environment, environments, previewConnection, serverParam, workspaceOf } from '../shared/config.mjs';
import { api, definitions, fail, powerBiReports, renderPaginated, renderPdf, stamp } from '../shared/powerbi.mjs';
import { compareDefinitions, legacyVisual, withoutSynonyms } from './compare.mjs';
import { compareRdl, normalized, readableRdl, stripBom } from '../shared/rdl.mjs';
import { gitDiff, inParallel, readArgs, safe, unq } from '../shared/util.mjs';

const str = { type: 'string' }, bool = { type: 'boolean' };
const { values: opt, positionals: named } = readArgs({
	from: str, to: str, as: str, 'as-base': str, 'as-head': str, db: str, title: str, note: str,
	rdl: bool, param: { type: 'string', multiple: true }, 'no-render': bool,
	'images-from': str, rerender: str,
});
const rdlMode = !!opt.rdl;
const params = (opt.param || []).map(kv => { const eq = kv.indexOf('='); if (eq < 1) fail('--param needs name=value'); return { name: kv.slice(0, eq), value: kv.slice(eq + 1) }; });
const [firstEnv, secondEnv] = Object.keys(environments);
const from = opt.from ?? (rdlMode ? 'local' : firstEnv), to = opt.to ?? secondEnv;
const db = opt.db ?? to;
for (const e of [to, ...(rdlMode && from === 'local' ? [db] : [from])]) environment(e); // stops on a wrong name
// Each environment has its own orgs, so each side renders as an org with data there. --as sets both.
const orgs = { base: opt['as-base'] ?? opt.as ?? environments[to].org, head: opt['as-head'] ?? opt.as ?? environments[from]?.org };
const title = opt.title ?? `${from} to ${to}`, note = opt.note ?? '';
// --images-from <review folder> reuses that review's page images instead of rendering again;
// --rerender base|head renders that side anyway.
const imagesFrom = opt['images-from'], rerender = opt.rerender;
const render = !opt['no-render'];

const outDir = path.join(rdlMode ? paginatedDir : visualDir, to, 'reviews', `${from}-to-${to}_${stamp()}`);
const imgDir = path.join(outDir, 'images');
fs.mkdirSync(imgDir, { recursive: true });

// ------------------------------------------------------------------ readable copies for the diff

const text = p => Buffer.from(p.payload, 'base64').toString('utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
const tidy = s => s.split('\n').map(l => l.trimEnd()).join('\n').trim() + '\n';
const autoDate = s => /LocalDateTable_|DateTableTemplate_/.test(s);
const round = v => Array.isArray(v) ? v.map(round)
	: v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, round(x)]))
		: typeof v === 'number' ? Math.round(v * 1000) / 1000 : v;
const json = v => JSON.stringify(round(v), null, 2) + '\n';

// Table members sorted by name, so a column moving within the file isn't a change.
function sortedTable(s) {
	const lines = s.split('\n');
	const head = [], members = [];
	for (const line of lines) {
		if (/^\t(column|measure|partition|hierarchy|calculationGroup) /.test(line)) members.push([line]);
		else if (members.length && (/^\t\t|^\s*$/.test(line))) members.at(-1).push(line);
		else if (members.length && /^\t\S/.test(line)) members.push([line]); // table annotations after members
		else head.push(line);
	}
	members.sort((a, b) => a[0].localeCompare(b[0]));
	const block = m => m.map(l => l.trimEnd()).join('\n').replace(/\n+$/, '');
	return tidy([...head, '', members.map(block).join('\n\n')].join('\n'));
}

function readable(def) {
	const files = {};
	for (const p of def.model) {
		const f = p.path;
		if (!f.startsWith('definition/') || autoDate(f)) continue;
		const s = text(p), name = 'model/' + f.slice(11);
		if (f.startsWith('definition/tables/')) files[name] = sortedTable(s);
		else if (f === 'definition/relationships.tmdl') {
			const blocks = s.split(/\n(?=relationship )/).filter(b => b.trim() && !autoDate(b))
				.map(b => { const from = b.match(/fromColumn: (.+)/)?.[1].trim(), to = b.match(/toColumn: (.+)/)?.[1].trim(); return `relationship ${from} -> ${to}\n` + b.split('\n').slice(1).filter(l => !/^\s*(fromColumn|toColumn):/.test(l)).join('\n'); });
			files[name] = tidy(blocks.sort().join('\n\n'));
		} else if (f === 'definition/expressions.tmdl') {
			// These parameters are set per environment by deployment rules.
			files[name] = tidy(s.split(/\n(?=expression )/).filter(b => ![databaseParam, serverParam].includes(unq(b.match(/^expression (.+?) =/)?.[1] ?? ''))).join('\n'));
		} else if (f === 'definition/model.tmdl') files[name] = tidy(s.split('\n').filter(l => !autoDate(l)).join('\n'));
		else files[name] = tidy(withoutSynonyms(s));
	}
	const pages = {};
	for (const p of def.report) {
		const m = p.path.match(/^definition\/pages\/([^/]+)\/page\.json$/);
		if (m) pages[m[1]] = safe(JSON.parse(text(p)).displayName || m[1]);
	}
	for (const p of def.report) {
		const f = p.path;
		if (f === 'definition.pbir' || f.startsWith('StaticResources/RegisteredResources/') && !f.endsWith('.json') || !/\.json$/.test(f)) continue;
		const v = f.match(/^definition\/pages\/([^/]+)\/visuals\/([^/]+)\/visual\.json$/);
		const pg = f.match(/^definition\/pages\/([^/]+)\/page\.json$/);
		if (v) {
			const j = JSON.parse(text(p));
			files[`report/${pages[v[1]] || v[1]}/${j.visual?.visualType || 'visual'}-${v[2].slice(0, 8)}.json`] = json(j);
		} else if (pg) files[`report/${pages[pg[1]]}/page.json`] = json(JSON.parse(text(p)));
		else if (f === 'report.json') {
			// The older single-file format: one readable file per visual, with its config unpacked.
			const j = JSON.parse(text(p));
			for (const s of j.sections || []) {
				for (const vc of s.visualContainers || []) {
					const v = legacyVisual(vc);
					files[`report/${safe(s.displayName)}/${v.config.singleVisual?.visualType || 'visual'}-${(v.config.name || '').slice(0, 8)}.json`] = json(v);
				}
				const { visualContainers, ...page } = s;
				files[`report/${safe(s.displayName)}/page.json`] = json({ ...page, config: JSON.parse(page.config || '{}') });
			}
			const { sections, ...settings } = j;
			files['report/report.json'] = json({ ...settings, config: JSON.parse(settings.config || '{}') });
		} else files['report/' + f.replace(/^definition\//, '')] = json(JSON.parse(text(p)));
	}
	return files;
}

const unifiedDiff = (base, head) => gitDiff(base, head, '--no-color', '-U3').replace(/(a|b)\/(base|head)\//g, '$1/');

// ------------------------------------------------------------------ renders

function pdfToImages(pdf, prefix) {
	const tmp = path.join(os.tmpdir(), `review-${process.pid}-${Math.random().toString(36).slice(2)}.pdf`);
	fs.writeFileSync(tmp, pdf);
	const r = spawnSync('python', [path.join(import.meta.dirname, 'pdf-pages.py'), tmp, path.join(imgDir, prefix)], { encoding: 'utf8', env: process.env });
	fs.rmSync(tmp, { force: true });
	if (r.error) throw new Error(`could not run python: ${r.error.message}`);
	if (r.status !== 0) throw new Error('pdf-pages.py: ' + (r.stderr || r.stdout).trim().split('\n').pop());
	return r.stdout.trim().split(/\r?\n/).map(f => 'images/' + path.basename(f));
}

// The page images for one side: copied from an earlier review (--images-from) or rendered now.
async function sideImages(item, slug, side, label, renderSide) {
	if (imagesFrom && rerender !== side) {
		const old = path.join(imagesFrom, 'images');
		const pages = fs.existsSync(old) ? fs.readdirSync(old).filter(f => f.startsWith(`${slug}-${side}-`)).sort((a, b) => parseInt(a.split('-').pop()) - parseInt(b.split('-').pop())) : [];
		for (const f of pages) fs.copyFileSync(path.join(old, f), path.join(imgDir, f));
		if (pages.length) item.images[side] = pages.map(f => 'images/' + f);
	} else if (render) {
		try { item.images[side] = pdfToImages(await renderSide(), `${slug}-${side}`); }
		catch (e) { item.errors.push(`render ${label}: ${e.message}`); }
	}
}

// ------------------------------------------------------------------ Power BI reports

async function reviewPowerBi() {
	const [headReports, baseReports] = await Promise.all([powerBiReports(from), powerBiReports(to)]);
	const baseByName = Object.fromEntries(baseReports.map(r => [r.name, r]));
	for (const n of named) if (!headReports.some(r => r.name === n)) fail(`${n} not found in ${from}`);
	// Dev-only reports never move on, so they're left out unless named.
	const queue = headReports.filter(r => named.length ? named.includes(r.name) : !devOnly.includes(r.name));
	const results = [];
	let done = 0;
	await inParallel(queue, async head => {
		const base = baseByName[head.name];
		const item = { name: head.name, status: base ? 'changed' : 'new', ids: { [from]: head.id, [to]: base?.id }, changes: [], diff: '', images: {}, errors: [] };
		try {
			const hd = await definitions(head);
			const bd = base ? await definitions(base) : { report: [], model: [] };
			item.changes = compareDefinitions(bd, hd);
			if (base && !item.changes.length) item.status = 'same';
			if (item.status !== 'same' || named.length) {
				item.diff = unifiedDiff(base ? readable(bd) : {}, readable(hd));
				const slug = safe(head.name).replace(/\s+/g, '-');
				for (const [side, r] of [['base', base], ['head', head]])
					if (r) await sideImages(item, slug, side, r.env, () => renderPdf(r, orgs[side]));
			}
		} catch (e) {
			item.errors.push(e.message);
		}
		if (item.status !== 'same' || named.length) results.push(item);
		console.log(`[${++done}] ${head.name}: ${item.status}, ${item.changes.length} change(s)${item.errors.length ? ', ' + item.errors.join('; ') : ''}`);
	});
	return { kind: 'powerbi', orgs: render ? orgs : null, reports: results };
}

// ------------------------------------------------------------------ paginated reports

// The paginated reports deployed in an environment: its pipeline workspace plus any client workspaces.
async function paginatedReports(env) {
	const spaces = [[environments[env].workspace, null], ...Object.entries(clientWorkspaces).filter(([, w]) => w[env]).map(([c, w]) => [w[env], c])];
	const lists = await Promise.all(spaces.map(async ([ws, client]) => (await api(`groups/${ws}/reports`)).value
		.filter(r => r.reportType === 'PaginatedReport')
		.map(r => ({ name: r.name, id: r.id, ws, env, client }))));
	return lists.flat();
}

const deployedRdl = async r => stripBom((await api(`groups/${r.ws}/reports/${r.id}/Export`, { raw: true })).toString('utf8'));

// The deployed report's data source binding; a wrong database or a missing gateway is a warning.
async function binding(r, item) {
	const want = { server: environments[r.env].server || process.env.DB_SERVER, database: environments[r.env].database };
	for (const d of (await api(`groups/${r.ws}/reports/${r.id}/datasources`)).value || []) {
		const c = d.connectionDetails || {};
		item.info.push(`${r.env}: data source ${d.name} reads ${c.server}/${c.database}, gateway ${d.gatewayId ? 'bound' : process.env.GATEWAY_ID ? 'NOT BOUND' : 'none'}`);
		if (c.database !== want.database) item.warnings.push(`${r.env}: data source ${d.name} reads ${c.database}, expected ${want.database}`);
		if (want.server && c.server !== want.server) item.warnings.push(`${r.env}: data source ${d.name} is on ${c.server}, expected ${want.server}`);
		if (process.env.GATEWAY_ID && !d.gatewayId) item.warnings.push(`${r.env}: data source ${d.name} is not bound to the gateway`);
	}
}

// Renders a local .rdl on this machine with RdlPreview.exe against --db. Read-only: every query runs in
// a transaction that is rolled back.
function renderLocal(file) {
	const out = path.join(os.tmpdir(), `review-${process.pid}-${Math.random().toString(36).slice(2)}.pdf`);
	const conn = previewConnection(db);
	const argv = [file, '--out', out, '--images', imagesDir, ...params.flatMap(p => ['--param', `${p.name}=${p.value}`])];
	return new Promise((ok, no) => {
		const child = spawn(previewExe, argv, { env: { ...process.env, RDLPREVIEW_CONN: conn } });
		let log = '';
		child.stdout.on('data', d => log += d);
		child.stderr.on('data', d => log += d);
		child.on('error', no);
		child.on('close', code => {
			if (code !== 0 || !fs.existsSync(out)) return no(new Error(log.trim().split(/\r?\n/).pop() || `RdlPreview exited ${code}`));
			const pdf = fs.readFileSync(out);
			fs.rmSync(out, { force: true });
			ok(pdf);
		});
	});
}

// Local .rdl files named on the command line, or the .rdl files in named folders. Files named one by
// one are always in the review; files found in a folder only when they differ.
function localFiles() {
	const files = [];
	for (const a of named) {
		const p = path.resolve(a);
		if (!fs.existsSync(p)) fail('Not found: ' + p);
		if (fs.statSync(p).isDirectory()) files.push(...fs.readdirSync(p).filter(f => /\.rdl$/i.test(f)).sort().map(f => ({ file: path.join(p, f), explicit: false })));
		else files.push({ file: p, explicit: true });
	}
	if (!files.length) fail('Name the local .rdl files or folders to review, or use --from <env>.');
	return files.map(f => ({ ...f, name: path.basename(f.file).replace(/\.rdl$/i, '') }));
}

async function reviewRdl() {
	const local = from === 'local';
	const baseList = await paginatedReports(to);
	// Power BI matches report names without regard to case.
	const same = (a, b) => a.toLowerCase() === b.toLowerCase();
	let heads;
	if (local) heads = localFiles();
	else {
		const list = await paginatedReports(from);
		for (const n of named) if (!list.some(r => same(r.name, n))) fail(`${n} not found in ${from}`);
		heads = list.filter(r => !named.length || named.some(n => same(n, r.name))).map(r => ({ ...r, explicit: named.length > 0 }));
	}
	const results = [];
	let done = 0;
	await inParallel(heads, async head => {
		// The one a deploy would overwrite: the same client's, or where relay rdl deploy puts it.
		const ws = clientWorkspaces[head.client]?.[to] || workspaceOf(head.name, to).workspace;
		const base = baseList.find(r => r.ws === ws && same(r.name, head.name));
		const item = { name: head.name, status: base ? 'changed' : 'new', ids: { [to]: base?.id }, changes: [], diff: '', images: {}, errors: [], warnings: [], info: [] };
		if (local) item.info.push(`local file: ${head.file}`);
		else item.ids[from] = head.id;
		if (base && base.name !== head.name) item.warnings.push(`named ${base.name} in ${to}: Power BI ignores case, but relay rdl deploy matches names exactly`);
		try {
			const headText = local ? stripBom(fs.readFileSync(head.file, 'utf8')) : await deployedRdl(head);
			const baseText = base ? await deployedRdl(base) : null;
			if (base && normalized(baseText) === normalized(headText)) item.status = 'same';
			else item.changes = compareRdl(baseText ?? '<Report></Report>', headText);
			if (item.status !== 'same' || head.explicit) {
				item.diff = unifiedDiff(readableRdl(head.name, baseText), readableRdl(head.name, headText));
				if (base) await binding(base, item);
				if (!local) await binding(head, item);
				const slug = safe(head.name).replace(/\s+/g, '-');
				if (base) await sideImages(item, slug, 'base', `${to} (Power BI)`, () => renderPaginated(base.ws, base.id, params));
				await sideImages(item, slug, 'head', local ? `local preview (${environments[db].database})` : `${from} (Power BI)`, () => local ? renderLocal(head.file) : renderPaginated(head.ws, head.id, params));
			}
		} catch (e) {
			item.errors.push(e.message);
		}
		if (item.status !== 'same' || head.explicit) results.push(item);
		console.log(`[${++done}] ${head.name}: ${item.status}, ${item.changes.length} change(s)${[...item.errors, ...item.warnings].map(s => ', ' + s).join('')}`);
	});
	return {
		kind: 'paginated', orgs: null, params,
		renders: render ? { base: `Power BI render in ${to}`, head: local ? `local preview against ${environments[db].database}` : `Power BI render in ${from}` } : null,
		reports: results,
	};
}

// ------------------------------------------------------------------ main

const out = rdlMode ? await reviewRdl() : await reviewPowerBi();
out.reports.sort((a, b) => a.name.localeCompare(b.name));
const review = { title, note, from, to, generatedAt: new Date().toISOString(), ...out };
fs.writeFileSync(path.join(outDir, 'review.json'), JSON.stringify(review, null, 1));
const template = fs.readFileSync(path.join(import.meta.dirname, 'review-template.html'), 'utf8');
fs.writeFileSync(path.join(outDir, 'index.html'), template.replace('__REVIEW_DATA__', () => JSON.stringify(review).replace(/</g, '\\u003c')));
console.log(`\n${out.reports.length} report(s) in the review\n  -> ${path.join(outDir, 'index.html')}`);
