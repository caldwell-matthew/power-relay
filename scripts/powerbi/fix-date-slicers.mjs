// Moves Between date slicers onto a calendar table, so row-level security can't shrink their range to
// one org's first and last dates.
//
//   relay fix-date-slicers <report> [<report> ...] [--env <env>]
//
// Works on the text copies that `relay get` saves in visual-reports\<env>\<report>\ and edits them in place;
// review and upload them with `relay push`. For each Between slicer on a date column it:
//   - relates the column to a calendar table, DateTable (Jan 1 of the first data year to the later of
//     today and the last data date). Slicers on several tables get one calendar per table,
//     "DateTable (<table>)". An existing calendar already related to the column keeps its extra
//     columns and only gets the new range. One that isn't a calculated table, or that has more than one
//     relationship, is never changed: a slicer that needs it has to be fixed by hand.
//   - adds a hidden "<column> (Day)" date-only column first if the column holds times of day
//   - points the slicer at the calendar's Date, keeping its title and formatting; a saved date range
//     is dropped
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import { textCopy } from '../shared/powerbi.mjs';
import { unq } from '../shared/util.mjs';

const reports = process.argv.slice(2);
const envAt = reports.indexOf('--env');
const env = envAt >= 0 ? reports.splice(envAt, 2)[1] : undefined;
if (!reports.length) {
	console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 16).join('\n'));
	process.exit(1);
}
const uuid = () => crypto.randomUUID();
const tq = s => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? s : `'${s.replace(/'/g, "''")}'`; // TMDL name
const dax = (t, c) => `'${t.replace(/'/g, "''")}'[${c.replace(/]/g, ']]')}]`;
const CAL = 'DateTable';

function calendarSource(t, c) {
	return [
		`VAR MinDate = MIN ( ${dax(t, c)} )`,
		'// End at today, or at the last data date if later (scheduled work), but no more than 5 years',
		'// ahead: one bad date (like the year 2926) would otherwise stretch every org\'s slicer',
		`VAR MaxDate = MAX ( TODAY (), MIN ( MAX ( ${dax(t, c)} ), EDATE ( TODAY (), 60 ) ) )`,
		'RETURN',
		'CALENDAR ( DATE ( YEAR ( COALESCE ( MinDate, TODAY () ) ), 1, 1 ), MaxDate )',
	];
}

// ------------------------------------------------------------------ model

function loadModel(dir) {
	const def = path.join(dir, 'definition');
	const tables = {};
	for (const f of fs.readdirSync(path.join(def, 'tables'))) {
		const file = path.join(def, 'tables', f);
		const text = fs.readFileSync(file, 'utf8');
		tables[unq(text.match(/^table (.+)$/m)[1])] = { file, text };
	}
	const relFile = path.join(def, 'relationships.tmdl');
	// writes: files to save, kept until the whole report worked so a failure changes nothing.
	return { def, tables, relFile, writes: new Map(), rels: fs.existsSync(relFile) ? fs.readFileSync(relFile, 'utf8') : '' };
}

function columnBlock(text, col) {
	const lines = text.split(/\r?\n/);
	const i = lines.findIndex(l => { const m = l.match(/^\tcolumn (.+?)(?: = .*)?$/); return m && unq(m[1]) === col; });
	if (i < 0) return null;
	let j = i + 1;
	while (j < lines.length && !/^\t\S/.test(lines[j])) j++;
	return lines.slice(i, j).join('\n');
}

// Lines of a column definition, inserted before the table's first partition.
function addColumn(tbl, block) {
	const nl = tbl.text.includes('\r\n') ? '\r\n' : '\n';
	const t = tbl.text.replace(/\r\n/g, '\n');
	const at = t.search(/^\tpartition /m);
	tbl.text = (t.slice(0, at) + block + '\n\n' + t.slice(at)).replace(/\n/g, nl);
	tbl.changed = true;
}

function replaceCalendarSource(tbl, lines) {
	const nl = tbl.text.includes('\r\n') ? '\r\n' : '\n';
	const all = tbl.text.replace(/\r\n/g, '\n').split('\n');
	const p = all.findIndex(l => /^\tpartition .* = calculated$/.test(l));
	const s = all.findIndex((l, i) => i > p && /^\t\tsource =/.test(l));
	let e = s + 1;
	if (/^\t\tsource =\s*$/.test(all[s])) while (e < all.length && (/^\t\t\t/.test(all[e]) || (all[e].trim() === '' && /^\t\t\t/.test(all[e + 1] || '')))) e++;
	// Keep the existing ADDCOLUMNS columns ("Calendar Year", ...): the table's columns and measures use them.
	const old = all.slice(s + 1, e).map(l => l.replace(/^\t\t\t\t/, ''));
	const first = old.findIndex(l => /^\s{4}"[^"]+",/.test(l));
	if (first >= 0) {
		const last = old.map(l => l.trim()).lastIndexOf(')');
		lines = [...lines.slice(0, -1), 'ADDCOLUMNS (', '    ' + lines.at(-1) + ',', ...old.slice(first, last + 1)];
	}
	all.splice(s, e - s, '\t\tsource =', ...lines.map(l => '\t\t\t\t' + l));
	tbl.text = all.join(nl);
	tbl.changed = true;
}

// Returns the column to relate to the calendar: the slicer column itself if it holds whole dates, else a
// hidden date-only calculated column added next to it.
function dayColumn(model, t, c) {
	const tbl = model.tables[t];
	const block = columnBlock(tbl.text, c);
	if (!block) throw new Error(`column ${t}[${c}] not found`);
	if (/UnderlyingDateTimeDataType = Date\b/.test(block) && !/formatString: General Date/.test(block)) return c;
	const day = c + ' (Day)';
	if (!columnBlock(tbl.text, day)) {
		addColumn(tbl, [
			`\tcolumn ${tq(day)} = IF ( NOT ISBLANK ( ${dax(t, c)} ), DATE ( YEAR ( ${dax(t, c)} ), MONTH ( ${dax(t, c)} ), DAY ( ${dax(t, c)} ) ) )`,
			'\t\tdataType: dateTime',
			'\t\tformatString: Short Date',
			`\t\tlineageTag: ${uuid()}`,
			'\t\tsummarizeBy: none',
			'\t\tisHidden',
			'',
			'\t\tannotation SummarizationSetBy = Automatic',
			'',
			'\t\tannotation UnderlyingDateTimeDataType = Date',
		].join('\n'));
	}
	return day;
}

const relRef = (t, c) => `${tq(t)}.${tq(c)}`;
const isCalendar = t => /^DateTable( \(.+\))?$/.test(t);

// Whether this tool may write a calendar's formula. Not if it loads its data from somewhere, or if it has
// several relationships: the formula covers the dates of one column only.
function isOurs(model, cal) {
	const related = [...model.rels.matchAll(/toColumn: (.+)/g)].filter(m => unq(m[1].trim().slice(0, m[1].trim().lastIndexOf('.'))) === cal);
	return related.length === 1 && /^\tpartition .* = calculated\r?$/m.test(model.tables[cal].text);
}

// The calendar table for t[key]: an existing DateTable... already related from it, else a new one. A model
// whose slicers are on several tables gets one calendar per table ("DateTable (<table>)"), because one
// calendar related to tables that are related to each other would make ambiguous filter paths.
function calendarFor(model, t, key) {
	for (const block of model.rels.split(/\r?\n(?=relationship )/)) {
		const from = block.match(/fromColumn: (.+)/)?.[1].trim();
		const to = block.match(/toColumn: (.+)/)?.[1].trim();
		if (from !== relRef(t, key) || !to) continue;
		const name = unq(to.slice(0, to.lastIndexOf('.')));
		if (isCalendar(name) && model.tables[name]) return { name, existing: true };
	}
	const name = model.tables[CAL] ? `${CAL} (${t})` : CAL;
	if (model.tables[name]) throw new Error(`${name} exists but isn't related to ${t}[${key}]; fix by hand`);
	return { name, existing: false };
}

// Returns the name of the calendar table the slicer should use.
function ensureCalendar(model, t, c) {
	const key = dayColumn(model, t, c);
	const { name, existing } = calendarFor(model, t, key);
	if (existing) {
		if (!isOurs(model, name)) throw new Error(`${name} isn't a calculated table with a single relationship, so its dates can't be set here; fix the slicer on ${t}[${c}] by hand`);
		replaceCalendarSource(model.tables[name], calendarSource(t, key));
		return name;
	}
	model.tables[name] = {
		file: path.join(model.def, 'tables', name + '.tmdl'),
		changed: true,
		text: [
			`table ${tq(name)}`,
			`\tlineageTag: ${uuid()}`,
			'\tdataCategory: Time',
			'',
			'\tcolumn Date',
			'\t\tdataType: dateTime',
			'\t\tisKey',
			'\t\tformatString: Short Date',
			`\t\tlineageTag: ${uuid()}`,
			'\t\tsummarizeBy: none',
			'\t\tisNameInferred',
			'\t\tsourceColumn: [Date]',
			'',
			'\t\tannotation SummarizationSetBy = Automatic',
			'',
			'\t\tannotation UnderlyingDateTimeDataType = Date',
			'',
			`\tpartition ${tq(name)} = calculated`,
			'\t\tmode: import',
			'\t\tsource =',
			...calendarSource(t, key).map(l => '\t\t\t\t' + l),
			'',
		].join('\n'),
	};
	model.rels = (model.rels ? model.rels.replace(/\s*$/, '\n\n') : '') +
		`relationship ${uuid()}\n\tfromColumn: ${relRef(t, key)}\n\ttoColumn: ${relRef(name, 'Date')}\n`;
	model.relsChanged = true;
	const mf = path.join(model.def, 'model.tmdl');
	const m = model.writes.get(mf) ?? fs.readFileSync(mf, 'utf8');
	const lines = m.split(/\r?\n/);
	const ref = `ref table ${tq(name)}`;
	const last = lines.findLastIndex(l => l.startsWith('ref table '));
	if (last >= 0 && !lines.includes(ref)) {
		lines.splice(last + 1, 0, ref);
		model.writes.set(mf, lines.join(m.includes('\r\n') ? '\r\n' : '\n'));
	}
	return name;
}

// Brings every calendar this tool manages up to the current formula, so a rerun updates reports that
// were fixed with an older version.
function refreshCalendars(model) {
	let n = 0;
	for (const block of model.rels.split(/\r?\n(?=relationship )/)) {
		const from = block.match(/fromColumn: (.+)/)?.[1].trim();
		const to = block.match(/toColumn: (.+)/)?.[1].trim();
		if (!from || !to) continue;
		const cal = unq(to.slice(0, to.lastIndexOf('.')));
		if (!isCalendar(cal) || !model.tables[cal] || !isOurs(model, cal)) continue;
		const tbl = model.tables[cal];
		const before = tbl.text, wasChanged = tbl.changed;
		replaceCalendarSource(tbl, calendarSource(unq(from.slice(0, from.lastIndexOf('.'))), unq(from.slice(from.lastIndexOf('.') + 1))));
		if (tbl.text === before) tbl.changed = wasChanged;
		else n++;
	}
	return n;
}

function save(model) {
	for (const t of Object.values(model.tables)) if (t.changed) model.writes.set(t.file, t.text);
	if (model.relsChanged) model.writes.set(model.relFile, model.rels);
	for (const [file, text] of model.writes) fs.writeFileSync(file, text);
}

// ------------------------------------------------------------------ report

const isDateCol = (model, t, c) => { const b = model.tables[t] && columnBlock(model.tables[t].text, c); return !!b && /dataType: dateTime/.test(b); };
const isBetween = objects => { const m = objects?.data?.[0]?.properties?.mode?.expr?.Literal?.Value; return !m || m === "'Between'"; };
const calCol = cal => ({ Column: { Expression: { SourceRef: { Entity: cal } }, Property: 'Date' } });
// A saved selection names the old column, so it's dropped; the slicer then shows the whole calendar.
const dropSavedSelection = objects => { delete objects?.general?.[0]?.properties?.filter; };

function fixPbir(rdir, model) {
	const pages = path.join(rdir, 'definition', 'pages');
	let n = 0;
	for (const pg of fs.readdirSync(pages)) {
		const vd = path.join(pages, pg, 'visuals');
		if (!fs.existsSync(vd)) continue;
		for (const v of fs.readdirSync(vd)) {
			const f = path.join(vd, v, 'visual.json');
			if (!fs.existsSync(f)) continue;
			const j = JSON.parse(fs.readFileSync(f, 'utf8'));
			if (j.visual?.visualType !== 'slicer' || !isBetween(j.visual.objects)) continue;
			const proj = j.visual.query?.queryState?.Values?.projections?.[0];
			const c = proj?.field?.Column;
			const t = c?.Expression?.SourceRef?.Entity;
			if (!c || isCalendar(t) || !isDateCol(model, t, c.Property)) continue;
			const cal = ensureCalendar(model, t, c.Property);
			proj.displayName ??= c.Property; // what the header showed: the column name (nativeQueryRef can be "Name1")
			proj.field = calCol(cal);
			proj.queryRef = `${cal}.Date`;
			for (const s of j.visual.query.sortDefinition?.sort || []) s.field = calCol(cal);
			delete j.filterConfig;
			dropSavedSelection(j.visual.objects);
			model.writes.set(f, JSON.stringify(j, null, 2));
			n++;
		}
	}
	return n;
}

function fixLegacy(rdir, model) {
	const f = path.join(rdir, 'report.json');
	let raw = fs.readFileSync(f, 'utf8');
	const j = JSON.parse(raw.replace(/^﻿/, ''));
	let n = 0;
	for (const s of j.sections || []) for (const vc of s.visualContainers || []) {
		const cfg = JSON.parse(vc.config);
		const sv = cfg.singleVisual;
		if (sv?.visualType !== 'slicer' || !isBetween(sv.objects)) continue;
		const q = sv.prototypeQuery;
		const sel = q?.Select?.[0];
		const src = sel?.Column?.Expression?.SourceRef?.Source;
		const t = q?.From?.find(x => x.Name === src)?.Entity;
		const c = sel?.Column?.Property;
		if (!c || isCalendar(t) || !isDateCol(model, t, c)) continue;
		const cal = ensureCalendar(model, t, c);
		const oldRef = sel.Name;
		const label = sv.columnProperties?.[oldRef]?.displayName || sel.NativeReferenceName || c;
		const alias = q.From.some(x => x.Name === 'dt') ? 'dt_' : 'dt';
		q.From.push({ Name: alias, Entity: cal, Type: 0 });
		const col = { Column: { Expression: { SourceRef: { Source: alias } }, Property: 'Date' } };
		q.Select[0] = { ...col, Name: `${cal}.Date`, NativeReferenceName: label };
		for (const o of q.OrderBy || []) if (o.Expression?.Column?.Expression?.SourceRef?.Source === src) o.Expression = structuredClone(col);
		if (!q.Select.some(x => JSON.stringify(x).includes(`"Source":"${src}"`)) && !(q.OrderBy || []).some(x => JSON.stringify(x).includes(`"Source":"${src}"`))) q.From = q.From.filter(x => x.Name !== src);
		for (const p of sv.projections?.Values || []) if (p.queryRef === oldRef) p.queryRef = `${cal}.Date`;
		sv.columnProperties = { ...(sv.columnProperties || {}), [`${cal}.Date`]: { displayName: label } };
		delete sv.columnProperties[oldRef];
		dropSavedSelection(sv.objects);
		// Edit the text in place so the rest of the file keeps its formatting.
		const swap = (from, to) => {
			if (!raw.includes(from)) throw new Error('could not find the slicer text in report.json');
			raw = raw.replace(from, () => to);
		};
		swap(JSON.stringify(vc.config), JSON.stringify(JSON.stringify(cfg)));
		// Cached queries for the old field; Power BI rebuilds them.
		for (const k of ['queryBinary', 'query', 'dataTransforms']) {
			if (vc[k] === undefined) continue;
			const at = raw.indexOf(`"${k}": ${JSON.stringify(vc[k])}`);
			if (at < 0) throw new Error(`could not find ${k} in report.json`);
			const lineStart = raw.lastIndexOf('\n', at);
			const lineEnd = raw.indexOf('\n', at);
			raw = raw.slice(0, lineStart) + raw.slice(lineEnd);
		}
		n++;
	}
	if (n) {
		JSON.parse(raw.replace(/^﻿/, '')); // still valid
		model.writes.set(f, raw);
	}
	return n;
}

for (const r of reports) {
	const dir = textCopy(r, env);
	const model = loadModel(path.join(dir, r + '.SemanticModel'));
	const rdir = path.join(dir, r + '.Report');
	try {
		const n = fs.existsSync(path.join(rdir, 'definition', 'pages')) ? fixPbir(rdir, model) : fixLegacy(rdir, model);
		const updated = refreshCalendars(model);
		save(model);
		console.log(`${r}: ${n} slicer(s) moved to a calendar table${updated ? `, ${updated} calendar formula(s) updated` : ''}`);
	} catch (e) {
		console.error(`${r}: FAILED ${e.message} (nothing was changed)`);
		process.exitCode = 1;
	}
}
