// Compares two definitions of the same Power BI report (as returned by Fabric getDefinition) and lists
// what really differs: tables, columns, measures, calendar formulas, relationships and visuals. It
// ignores what is expected to differ between pipeline environments (the DATABASE_PARAMETER /
// SERVER_PARAMETER parameters in .env and the report's connection to its own workspace) and formatting (ordering, whitespace,
// number precision, cached queries).
//
//   compareDefinitions({ report, model }, { report, model }) -> [{ area, kind, item, detail? }]
//     area: 'model' | 'report'; kind: 'added' | 'removed' | 'changed'

import { databaseParam, serverParam } from '../shared/config.mjs';
import { unq } from '../shared/util.mjs';

const text = p => Buffer.from(p.payload, 'base64').toString('utf8').replace(/^﻿/, '');
const byPath = parts => Object.fromEntries((parts || []).map(p => [p.path, p]));
const norm = s => s.split(/\r?\n/).map(l => l.trimEnd()).filter(l => l.trim() !== '').join('\n');

// Sets of named blocks; reports added, removed and changed keys.
function diffMaps(a, b, area, label, out, describe = () => undefined) {
	for (const k of Object.keys(b)) {
		if (!(k in a)) out.push({ area, kind: 'added', item: `${label}${k}`, detail: describe(b[k]) });
		else if (a[k] !== b[k]) out.push({ area, kind: 'changed', item: `${label}${k}`, detail: describe(b[k], a[k]) });
	}
	for (const k of Object.keys(a)) if (!(k in b)) out.push({ area, kind: 'removed', item: `${label}${k}` });
}

// ------------------------------------------------------------------ model (TMDL)

// Splits a table .tmdl into its members ("column Date", "measure 'Total'", "partition ...") plus the
// table's own properties.
function tableMembers(s) {
	const members = {};
	const props = [];
	let key = null, lines = [];
	const flush = () => { if (key) members[key] = norm(lines.join('\n')); };
	for (const line of s.split(/\r?\n/).filter(l => !/^table /.test(l))) { // a /// description can come before it
		const m = line.match(/^\t(column|measure|partition|hierarchy|calculationGroup|calculationItem) (.+?)(?: =.*)?$/);
		if (m) {
			flush();
			key = `${m[1]} ${unq(m[2])}`;
			lines = [line];
		} else if (/^\t\S/.test(line)) {
			// A table-level line (lineageTag, annotation, ...), wherever it sits.
			flush();
			key = null;
			props.push(line);
		} else if (key) lines.push(line);
		else props.push(line);
	}
	flush();
	members.properties = norm(props.join('\n'));
	if (!members.properties) delete members.properties;
	return members;
}

const isCalendarSource = s => /CALENDAR/i.test(s);
function describeMember(now, before) {
	const src = now.match(/source =\s*\n([\s\S]*)/)?.[1];
	if (src && isCalendarSource(src)) return 'calendar formula: ' + norm(src).replace(/^\s+/gm, '').replace(/^\/\/.*\n?/gm, '').split('\n').join(' ');
	const expr = now.match(/^\t(?:column|measure) .+? = (.+)$/m)?.[1];
	if (expr) return 'formula: ' + expr;
	if (before && /isHidden/.test(now) !== /isHidden/.test(before)) return /isHidden/.test(now) ? 'now hidden' : 'now visible';
	return undefined;
}

function relationships(s) {
	const out = {};
	for (const block of (s || '').split(/\r?\n(?=relationship )/)) {
		const from = block.match(/fromColumn: (.+)/)?.[1].trim();
		const to = block.match(/toColumn: (.+)/)?.[1].trim();
		if (!from || !to || /LocalDateTable_|DateTableTemplate_/.test(to)) continue;
		out[`${from} -> ${to}`] = norm(block.split(/\r?\n/).slice(1).join('\n'));
	}
	return out;
}

function expressions(s) {
	const out = {};
	for (const block of (s || '').split(/\r?\n(?=expression )/)) {
		const name = block.match(/^expression (.+?) =/)?.[1];
		if (name && ![databaseParam, serverParam].includes(unq(name))) out[unq(name)] = norm(block);
	}
	return out;
}

// A translation file without the synonyms Power BI generates for Q&A (tens of thousands of lines).
export const withoutSynonyms = s => s.replace(/^\tlinguisticMetadata =.*\r?\n(?:(?:\t\t.*|[ \t]*)(?:\r?\n|$))*/m, '');

const autoDateTable = name => /^(LocalDateTable_|DateTableTemplate_)/.test(name);

function compareModel(a, b, out) {
	const A = byPath(a), B = byPath(b);
	const tables = parts => Object.fromEntries(Object.entries(parts)
		.filter(([p]) => /^definition\/tables\/.+\.tmdl$/.test(p))
		.map(([, p]) => { const s = text(p); return [unq(s.match(/^table (.+)$/m)[1]), s]; })
		.filter(([n]) => !autoDateTable(n)));
	const ta = tables(A), tb = tables(B);
	for (const t of Object.keys(tb)) {
		if (!(t in ta)) {
			const src = tb[t].match(/source =\s*\n([\s\S]*?)(?:\n\s*\n|\n\tannotation|$)/)?.[1] || '';
			out.push({ area: 'model', kind: 'added', item: `table ${t}`, detail: isCalendarSource(src) ? describeMember(tb[t]) : undefined });
		} else diffMaps(tableMembers(ta[t]), tableMembers(tb[t]), 'model', `${t}: `, out, describeMember);
	}
	for (const t of Object.keys(ta)) if (!(t in tb)) out.push({ area: 'model', kind: 'removed', item: `table ${t}` });
	const file = (P, f) => P[f] ? text(P[f]) : '';
	diffMaps(relationships(file(A, 'definition/relationships.tmdl')), relationships(file(B, 'definition/relationships.tmdl')), 'model', 'relationship ', out);
	diffMaps(expressions(file(A, 'definition/expressions.tmdl')), expressions(file(B, 'definition/expressions.tmdl')), 'model', 'query/parameter ', out);
	for (const f of ['definition/model.tmdl', 'definition/database.tmdl']) {
		// model.tmdl lists tables ("ref table") and settings; order doesn't matter.
		const lines = s => new Set(norm(s).split('\n').filter(l => !/^ref table (LocalDateTable_|DateTableTemplate_)/.test(l)));
		const la = lines(file(A, f)), lb = lines(file(B, f));
		const added = [...lb].filter(l => !la.has(l) && !/^ref table /.test(l)), removed = [...la].filter(l => !lb.has(l) && !/^ref table /.test(l));
		if (added.length || removed.length) out.push({ area: 'model', kind: 'changed', item: f.replace('definition/', ''), detail: [...added.map(l => '+ ' + l.trim()), ...removed.map(l => '- ' + l.trim())].join('; ').slice(0, 300) });
	}
	const roles = P => Object.fromEntries(Object.entries(P).filter(([p]) => p.startsWith('definition/roles/')).map(([p, v]) => [p.slice(17, -5), norm(text(v))]));
	diffMaps(roles(A), roles(B), 'model', 'security role ', out);
	// Everything else (perspectives, translations, functions, ...), so a kind of file not listed above still shows up.
	const listed = /^definition\/(tables\/|roles\/|(relationships|expressions|model|database)\.tmdl$)/;
	const others = P => Object.fromEntries(Object.entries(P).filter(([p]) => p.startsWith('definition/') && !listed.test(p)).map(([p, v]) => [p.slice(11), norm(withoutSynonyms(text(v)))]));
	diffMaps(others(A), others(B), 'model', '', out);
}

// ------------------------------------------------------------------ report (PBIR and legacy report.json)

// Rounds numbers (positions) and sorts keys, so formatting doesn't count as a change.
function canon(v) {
	if (Array.isArray(v)) return v.map(canon);
	if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])]));
	if (typeof v === 'number') return Math.round(v * 1000) / 1000;
	return v;
}
const same = (x, y) => JSON.stringify(canon(x)) === JSON.stringify(canon(y));

function fieldsOf(visual) {
	const out = [];
	for (const role of Object.values(visual?.query?.queryState || {}))
		for (const p of role.projections || []) {
			const c = p.field?.Column || p.field?.Measure || p.field?.Aggregation?.Expression?.Column;
			const e = c?.Expression?.SourceRef?.Entity;
			if (e) out.push(`${e}[${c.Property}]`);
		}
	return out;
}

function legacyFields(sv) {
	const q = sv?.prototypeQuery;
	const alias = Object.fromEntries((q?.From || []).map(f => [f.Name, f.Entity]));
	return (q?.Select || []).map(s => {
		const c = s.Column || s.Measure || s.Aggregation?.Expression?.Column;
		return c ? `${alias[c.Expression?.SourceRef?.Source] || '?'}[${c.Property}]` : s.Name;
	});
}

function describeVisual(type, fa, fb) {
	const gone = fa.filter(f => !fb.includes(f)), now = fb.filter(f => !fa.includes(f));
	return gone.length || now.length ? `${type}: ${gone.join(', ') || '(none)'} -> ${now.join(', ') || '(none)'}` : `${type}: filters, formatting, position or settings`;
}

function compareReport(a, b, out) {
	const A = byPath(a), B = byPath(b);
	const pageName = (P, id) => { try { return JSON.parse(text(P[`definition/pages/${id}/page.json`])).displayName; } catch { return id; } };
	const keys = new Set([...Object.keys(A), ...Object.keys(B)]);
	for (const p of keys) {
		if (p === 'definition.pbir' || p.startsWith('.pbi/') || p === '.platform') continue; // connection to its own workspace
		const ia = A[p], ib = B[p];
		const v = p.match(/^definition\/pages\/([^/]+)\/visuals\/([^/]+)\/visual\.json$/);
		if (v) {
			const ja = ia && JSON.parse(text(ia)), jb = ib && JSON.parse(text(ib));
			const type = (jb || ja).visual?.visualType || 'visual';
			const where = `page "${pageName(B[p] ? B : A, v[1])}", ${type} ${v[2].slice(0, 8)}`;
			if (!ja) out.push({ area: 'report', kind: 'added', item: where, detail: fieldsOf(jb.visual).join(', ') });
			else if (!jb) out.push({ area: 'report', kind: 'removed', item: where });
			else if (!same(ja, jb)) out.push({ area: 'report', kind: 'changed', item: where, detail: describeVisual(type, fieldsOf(ja.visual), fieldsOf(jb.visual)) });
			continue;
		}
		if (p === 'report.json') { compareLegacy(ia && JSON.parse(text(ia)), ib && JSON.parse(text(ib)), out); continue; }
		if (!ia || !ib) { out.push({ area: 'report', kind: ia ? 'removed' : 'added', item: p }); continue; }
		if (ia.payload === ib.payload) continue;
		if (p.endsWith('.json')) { if (!same(JSON.parse(text(ia)), JSON.parse(text(ib)))) out.push({ area: 'report', kind: 'changed', item: p }); }
		else out.push({ area: 'report', kind: 'changed', item: p });
	}
}

// A visual of the older single-file format with its JSON strings unpacked. queryBinary, query and
// dataTransforms are cached copies of the visual's query, so they're left out.
export function legacyVisual({ queryBinary, query, dataTransforms, ...vc }) {
	return { ...vc, filters: JSON.parse(vc.filters || '[]'), config: JSON.parse(vc.config) };
}

function compareLegacy(a, b, out) {
	const containers = j => {
		const m = {};
		for (const s of j?.sections || []) for (const vc of s.visualContainers || []) {
			const v = legacyVisual(vc);
			m[`page "${s.displayName}", ${v.config.singleVisual?.visualType || 'visual'} ${(v.config.name || '').slice(0, 8)}`] = v;
		}
		return m;
	};
	const ca = containers(a), cb = containers(b);
	for (const k of Object.keys(cb)) {
		if (!(k in ca)) out.push({ area: 'report', kind: 'added', item: k, detail: legacyFields(cb[k].config.singleVisual).join(', ') });
		else if (!same(ca[k], cb[k])) out.push({ area: 'report', kind: 'changed', item: k, detail: describeVisual(cb[k].config.singleVisual?.visualType || 'visual', legacyFields(ca[k].config.singleVisual), legacyFields(cb[k].config.singleVisual)) });
	}
	for (const k of Object.keys(ca)) if (!(k in cb)) out.push({ area: 'report', kind: 'removed', item: k });
	const rest = j => { const { sections, ...r } = j || {}; return { ...r, pages: (sections || []).map(({ visualContainers, ...s }) => s) }; };
	if (!same(rest(a), rest(b))) out.push({ area: 'report', kind: 'changed', item: 'report or page settings' });
}

export function compareDefinitions(from, to) {
	const out = [];
	compareModel(from.model, to.model, out);
	compareReport(from.report, to.report, out);
	return out;
}
