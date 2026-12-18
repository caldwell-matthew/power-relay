// Shared paginated report (.rdl) helpers for relay rdl and relay review. No API calls here.
//
//   normalized(text)          the report as text for comparing: images as [image <hash>], line endings
//                             unified, Report Builder's save timestamp and the per-environment database
//                             name ignored
//   readableRdl(name, text)   { 'path': text } files for a line diff: data sources, one file per dataset
//                             (SQL, query parameters, fields), parameters, embedded images and the layout
//   compareRdl(a, b)          [{ area, kind, item, detail? }] what differs, item by item
//     area: 'datasource' | 'dataset' | 'parameter' | 'image' | 'layout' | 'settings'

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import { imagesDir } from './paths.mjs';
import { safe } from './util.mjs';

export const sha10 = buf => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);
export const stripBom = s => s.replace(/^﻿/, '');

// An unpacked image's hash, from the file itself: people swap an image by overwriting the file, which keeps
// the old hash in its name. The name is only used when the file isn't there.
function imageHash(file) {
	const p = path.join(imagesDir, file);
	return fs.existsSync(p) ? sha10(fs.readFileSync(p)) : file.match(/-([0-9a-f]{10})\.\w+$/)?.[1];
}

export function normalized(text) {
	return stripBom(text)
		.replace(/^[ \t]*<am:LastModifiedTimestamp>[^<]*<\/am:LastModifiedTimestamp>\r?\n/gm, '')
		.replace(/^[ \t]*<rd:Selected>true<\/rd:Selected>\r?\n/gm, '')
		.replace(/(<ConnectString>[^<]*Initial Catalog=)[^;<]*/g, '$1(per environment)')
		.replace(/<ImageData>images:([^<]+)<\/ImageData>/g, (m, file) => { const hash = imageHash(file); return hash ? `<ImageData>[image ${hash}]</ImageData>` : m; })
		.replace(/<ImageData>([^<]*)<\/ImageData>/g, (m, b64) => b64.startsWith('[image') ? m : `<ImageData>[image ${sha10(Buffer.from(b64.replace(/\s/g, ''), 'base64'))}]</ImageData>`)
		.replace(/\r\n/g, '\n');
}

// The databases a report's connections name that aren't in `known`, when it names more than one. A report
// with a single database, whatever it is called, can safely be pointed at another environment's.
export function otherDatabases(text, known) {
	const names = [...new Set([...text.matchAll(/<ConnectString>([^<]*)/g)].map(m => m[1].match(/(?:Initial Catalog|Database)\s*=\s*([^;]*)/i)?.[1].trim().toLowerCase()).filter(Boolean))];
	const ours = known.map(k => k.toLowerCase());
	return names.length > 1 ? names.filter(n => !ours.includes(n)) : [];
}

// ---------------------------------------------------------------- parsing

const decode = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#xD;/gi, '').replace(/&#xA;/gi, '\n').replace(/&amp;/g, '&');
const tag = (s, t) => { const m = s.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`)); return m ? decode(m[1]) : undefined; };
const tags = (s, t) => [...s.matchAll(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`, 'g'))].map(m => decode(m[1]));
const named = (s, t) => [...s.matchAll(new RegExp(`<${t} Name="([^"]+)">([\\s\\S]*?)</${t}>`, 'g'))].map(m => ({ name: decode(m[1]), body: m[2] }));
const block = (s, t) => s.match(new RegExp(`<${t}>[\\s\\S]*?</${t}>`))?.[0] || '';
const dedent = s => { const ls = s.replace(/^\n+|\s+$/g, '').split('\n'); const n = Math.min(...ls.filter(l => l.trim()).map(l => l.match(/^\s*/)[0].length)); return ls.map(l => l.slice(n)).join('\n'); };

function dataSources(x) {
	return named(block(x, 'DataSources'), 'DataSource').map(({ name, body }) => ({
		name,
		text: [
			`data source ${name}`,
			...(tag(body, 'DataSourceReference') ? [`  shared: ${tag(body, 'DataSourceReference')}`] : []),
			...(tag(body, 'DataProvider') ? [`  provider: ${tag(body, 'DataProvider')}`] : []),
			...(tag(body, 'ConnectString') ? [`  connection: ${tag(body, 'ConnectString')}`] : []),
			...(tag(body, 'IntegratedSecurity') ? [`  integrated security: ${tag(body, 'IntegratedSecurity')}`] : []),
		].join('\n') + '\n',
	}));
}

function dataSets(x) {
	return named(block(x, 'DataSets'), 'DataSet').map(({ name, body }) => {
		const query = block(body, 'Query');
		const params = named(query, 'QueryParameter').map(p => `${p.name} = ${tag(p.body, 'Value') ?? ''}`);
		const fields = named(block(body, 'Fields'), 'Field').map(f => `${f.name}: ${tag(f.body, 'DataField') ?? 'expression ' + (tag(f.body, 'Value') ?? '')}${tag(f.body, 'rd:TypeName') ? ' (' + tag(f.body, 'rd:TypeName').replace(/^System\./, '') + ')' : ''}`);
		const filters = block(body, 'Filters');
		const sql = (tag(query, 'CommandText') ?? '').replace(/\r\n/g, '\n').split('\n').map(l => l.trimEnd()).join('\n').trim();
		const head = [
			`-- dataset ${name}`,
			`-- data source: ${tag(query, 'DataSourceName') ?? tag(body, 'SharedDataSetReference') ?? '?'}${tag(query, 'CommandType') ? ', command type ' + tag(query, 'CommandType') : ''}`,
			...(params.length ? ['-- query parameters:', ...params.map(p => '--   ' + p)] : []),
			...(fields.length ? ['-- fields:', ...fields.map(f => '--   ' + f)] : []),
			...(filters ? ['-- filters:', ...dedent(filters).split('\n').map(l => '--   ' + l)] : []),
		];
		return { name, sql, params, fields, filters, text: head.join('\n') + '\n\n' + sql + '\n' };
	});
}

function parameters(x) {
	const list = named(block(x, 'ReportParameters'), 'ReportParameter').map(({ name, body }) => {
		const def = block(body, 'DefaultValue'), valid = block(body, 'ValidValues');
		const values = s => s.match(/<DataSetReference>/) ? `from dataset ${tag(s, 'DataSetName')} (${tag(s, 'ValueField')}${tag(s, 'LabelField') ? ' / ' + tag(s, 'LabelField') : ''})` : tags(s, 'Value').map(v => JSON.stringify(v)).join(', ') || '(none)';
		const lines = [`parameter ${name}`, `  type: ${tag(body, 'DataType') ?? 'String'}`];
		if (tag(body, 'Prompt') !== undefined) lines.push(`  prompt: ${tag(body, 'Prompt')}`);
		for (const p of ['Hidden', 'Nullable', 'AllowBlank', 'MultiValue', 'UsedInQuery']) if (tag(body, p)) lines.push(`  ${p.replace(/^./, c => c.toLowerCase())}: ${tag(body, p)}`);
		if (def) lines.push(`  default: ${values(def)}`);
		if (valid) lines.push(`  available values: ${values(valid)}`);
		return { name, text: lines.join('\n') };
	});
	const layout = block(x, 'ReportParametersLayout');
	const cells = [...layout.matchAll(/<CellDefinition>([\s\S]*?)<\/CellDefinition>/g)].map(m => `  row ${tag(m[1], 'RowIndex')}, column ${tag(m[1], 'ColumnIndex')}: ${tag(m[1], 'ParameterName')}`);
	return { list, layoutText: cells.length ? `prompt layout (${tag(layout, 'NumberOfColumns') ?? '?'} columns, ${tag(layout, 'NumberOfRows') ?? '?'} rows)\n${cells.join('\n')}` : '' };
}

function embeddedImages(x) {
	return named(block(x, 'EmbeddedImages'), 'EmbeddedImage').map(({ name, body }) => {
		const data = (tag(body, 'ImageData') ?? '').trim(), mime = tag(body, 'MIMEType') ?? '';
		let hash = '?', kb = '?';
		const ph = data.match(/^images:(.*-([0-9a-f]{10})\.\w+)$/);
		if (ph) {
			hash = ph[2];
			const f = path.join(imagesDir, ph[1]);
			if (fs.existsSync(f)) kb = Math.round(fs.statSync(f).size / 1024);
		} else if (/^\[image /.test(data)) hash = data.slice(7, -1);
		else if (data) { const b = Buffer.from(data.replace(/\s/g, ''), 'base64'); hash = sha10(b); kb = Math.round(b.length / 1024); }
		return { name, hash, text: `image ${name}: ${mime}, ${kb} KB, [image ${hash}]` };
	});
}

// The report's layout as a tree of named report items (and the sections that hold them). Each item's
// "own" text has its child items replaced by a one-line reference, so a change to a textbox inside a
// table counts against the textbox, not the table too.
const ITEM_TYPES = 'Tablix|Textbox|Image|Subreport|Chart|Rectangle|Line|Map|GaugePanel|Gauge|List|CustomReportItem';
const SECTION_TYPES = 'ReportSection|Body|Page|PageHeader|PageFooter';
function layoutItems(x) {
	const sections = block(x, 'ReportSections');
	const re = new RegExp(`<(/?)(${ITEM_TYPES}|${SECTION_TYPES})((?:\\s+[\\w:]+="[^"]*")*)\\s*(/?)>`, 'g');
	const items = [], stack = [];
	let sectionN = 0;
	for (let m; (m = re.exec(sections));) {
		const [whole, close, type, attrs, selfClose] = m;
		if (!close) {
			const name = attrs.match(/Name="([^"]+)"/)?.[1];
			const isSection = new RegExp(`^(${SECTION_TYPES})$`).test(type);
			if (!isSection && !name) continue; // e.g. <Line> inside a chart that isn't a report item
			if (type === 'ReportSection') sectionN++;
			const parent = stack.at(-1);
			const label = isSection ? (type === 'ReportSection' ? `report section ${sectionN}` : `${sectionN > 1 ? `section ${sectionN} ` : ''}${type === 'Page' ? 'page setup' : type.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()}`) : `${type} ${decode(name)}`;
			const item = { type, label, start: m.index, children: [], parent };
			if (selfClose) { item.end = re.lastIndex; items.push(item); parent?.children.push(item); continue; }
			stack.push(item);
		} else {
			const item = stack.pop();
			if (!item || item.type !== type) continue;
			item.end = re.lastIndex;
			items.push(item);
			item.parent?.children.push(item);
		}
	}
	for (const it of items) {
		let own = '', at = it.start;
		for (const c of it.children.sort((a, b) => a.start - b.start)) { own += sections.slice(at, c.start) + `<!--item ${c.label}-->`; at = c.end; }
		own += sections.slice(at, it.end);
		it.own = own;
		it.full = sections.slice(it.start, it.end);
	}
	// Report-level settings: everything outside the parts listed separately.
	const rest = x.replace(/<(DataSources|DataSets|ReportParameters|ReportParametersLayout|EmbeddedImages|ReportSections|am:AuthoringMetadata)>[\s\S]*?<\/\1>/g, `<$1 />`);
	return { items, sections, settings: rest };
}

function parse(text) {
	const x = normalized(text);
	return { x, dataSources: dataSources(x), dataSets: dataSets(x), parameters: parameters(x), images: embeddedImages(x), layout: layoutItems(x) };
}

// ---------------------------------------------------------------- readable copies for the diff

export function readableRdl(name, text) {
	if (text == null) return {};
	const r = parse(text), dir = safe(name) + '/', files = {};
	if (r.dataSources.length) files[dir + 'datasources.txt'] = r.dataSources.map(d => d.text).join('\n');
	for (const d of r.dataSets) files[`${dir}datasets/${safe(d.name)}.sql`] = d.text;
	if (r.parameters.list.length || r.parameters.layoutText) files[dir + 'parameters.txt'] = [...r.parameters.list.map(p => p.text), r.parameters.layoutText].filter(Boolean).join('\n\n') + '\n';
	if (r.images.length) files[dir + 'images.txt'] = r.images.map(i => i.text).join('\n') + '\n';
	// The layout without the parts above, which are shown on their own.
	files[dir + 'layout.xml'] = dedent(r.layout.sections) + '\n';
	files[dir + 'report.xml'] = r.layout.settings.trim() + '\n';
	return files;
}

// ---------------------------------------------------------------- what changed

function diffNamed(a, b, area, describe, out) {
	const A = Object.fromEntries(a.map(i => [i.key, i])), B = Object.fromEntries(b.map(i => [i.key, i]));
	for (const k of Object.keys(B)) {
		if (!(k in A)) out.push({ area, kind: 'added', item: k, detail: describe(B[k]) });
		else if (A[k].cmp !== B[k].cmp) out.push({ area, kind: 'changed', item: k, detail: describe(B[k], A[k]) });
	}
	for (const k of Object.keys(A)) if (!(k in B)) out.push({ area, kind: 'removed', item: k });
}

const listDiff = (was, now, what) => {
	const gone = was.filter(x => !now.includes(x)), added = now.filter(x => !was.includes(x));
	return gone.length || added.length ? [`${what}: ${[...added.map(x => '+ ' + x), ...gone.map(x => '- ' + x)].join('; ')}`] : [];
};
const squash = s => s.replace(/\s+/g, ' ').trim();
const clip = (s, n = 160) => s.length > n ? s.slice(0, n - 1) + '…' : s;
const textOf = s => [...s.matchAll(/<TextRun>([\s\S]*?)<\/TextRun>/g)].map(m => tag(m[1], 'Value') ?? '').join(' ');

function describeItem(now, was) {
	if (now.type === 'Textbox') {
		const t = clip(squash(textOf(now.own)));
		if (!was) return t ? `text: ${t}` : undefined;
		const w = clip(squash(textOf(was.own)));
		return t !== w ? `text: ${w || '(empty)'} -> ${t || '(empty)'}` : 'formatting, position or settings';
	}
	if (now.type === 'Subreport') return `subreport ${tag(now.own, 'ReportName')}`;
	if (now.type === 'Tablix' || now.type === 'Chart' || now.type === 'Map') {
		const ds = tag(now.own, 'DataSetName'), wds = was && tag(was.own, 'DataSetName');
		const parts = [];
		if (!was) parts.push(`dataset ${ds}`);
		else if (ds !== wds) parts.push(`dataset ${wds} -> ${ds}`);
		if (was) {
			const groups = s => [...s.matchAll(/<Group Name="([^"]+)">/g)].map(m => m[1]);
			parts.push(...listDiff(groups(was.own), groups(now.own), 'groups'));
		}
		return parts.join('; ') || (was ? 'layout, formatting or settings' : undefined);
	}
	if (now.type === 'Image') return `source ${tag(now.own, 'Source')}: ${tag(now.own, 'Value')}`;
	return was ? 'size, formatting or settings' : undefined;
}

export function compareRdl(aText, bText) {
	const a = parse(aText), b = parse(bText), out = [];
	diffNamed(a.dataSources.map(d => ({ key: `data source ${d.name}`, cmp: d.text, ...d })), b.dataSources.map(d => ({ key: `data source ${d.name}`, cmp: d.text, ...d })),
		'datasource', d => d.text.split('\n').slice(1).map(s => s.trim()).filter(Boolean).join('; '), out);
	diffNamed(a.dataSets.map(d => ({ key: `dataset ${d.name}`, cmp: d.text, ...d })), b.dataSets.map(d => ({ key: `dataset ${d.name}`, cmp: d.text, ...d })), 'dataset', (now, was) => {
		if (!was) return `${now.fields.length} field(s)${now.params.length ? ', parameters ' + now.params.map(p => p.split(' = ')[0]).join(', ') : ''}`;
		const parts = [];
		if (now.sql !== was.sql) parts.push('SQL changed');
		parts.push(...listDiff(was.params, now.params, 'query parameters'), ...listDiff(was.fields, now.fields, 'fields'));
		if (now.filters !== was.filters) parts.push('filters changed');
		return parts.join('; ') || 'data source or settings';
	}, out);
	const pkey = p => ({ key: `parameter ${p.name}`, cmp: p.text, ...p });
	diffNamed(a.parameters.list.map(pkey), b.parameters.list.map(pkey), 'parameter', (now, was) => {
		const lines = now.text.split('\n').slice(1).map(s => s.trim());
		if (!was) return lines.join('; ');
		const before = was.text.split('\n').slice(1).map(s => s.trim());
		return [...lines.filter(l => !before.includes(l)).map(l => '+ ' + l), ...before.filter(l => !lines.includes(l)).map(l => '- ' + l)].join('; ');
	}, out);
	if (a.parameters.layoutText !== b.parameters.layoutText) out.push({ area: 'parameter', kind: 'changed', item: 'prompt layout' });
	diffNamed(a.images.map(i => ({ key: `image ${i.name}`, cmp: i.hash, ...i })), b.images.map(i => ({ key: `image ${i.name}`, cmp: i.hash, ...i })), 'image',
		(now, was) => was ? `[image ${was.hash}] -> [image ${now.hash}]` : now.text.replace(/^image [^:]+: /, ''), out);
	// An item's own properties, without its children (which are compared on their own).
	const lkey = i => ({ key: i.label, cmp: squash(i.own.replace(/<!--item [^>]*-->/g, '')), ...i });
	const layout = [];
	diffNamed(a.layout.items.map(lkey), b.layout.items.map(lkey), 'layout', describeItem, layout);
	// Inside an added or removed table, only the table itself is listed.
	const whole = new Set(layout.filter(c => c.kind !== 'changed').map(c => c.kind + ' ' + c.item));
	const within = (items, label, kind) => { for (let p = items.find(i => i.label === label)?.parent; p; p = p.parent) if (whole.has(kind + ' ' + p.label)) return true; return false; };
	out.push(...layout.filter(c => c.kind === 'changed' || !within(c.kind === 'added' ? b.layout.items : a.layout.items, c.item, c.kind)));
	if (squash(a.layout.settings) !== squash(b.layout.settings)) out.push({ area: 'settings', kind: 'changed', item: 'report settings (code, variables, language, page units...)' });
	return out;
}
