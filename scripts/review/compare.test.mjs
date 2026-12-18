// node --test. A change these miss would not show up in a review, or would read as "nothing to deploy".
import test from 'node:test';
import assert from 'node:assert/strict';

import { compareDefinitions } from './compare.mjs';
import { compareRdl, normalized, otherDatabases } from '../shared/rdl.mjs';

const rdl = ({ db = 'app_dev', sql = 'SELECT 1', prompt = 'From', image = 'aGVsbG8=', text = 'Total', second = '' } = {}) => `<Report>
  <DataSources><DataSource Name="DS"><ConnectionProperties><DataProvider>SQL</DataProvider><ConnectString>Data Source=s;Initial Catalog=${db}</ConnectString></ConnectionProperties></DataSource>${second}</DataSources>
  <DataSets><DataSet Name="Orders"><Query><DataSourceName>DS</DataSourceName><CommandText>${sql}</CommandText></Query><Fields><Field Name="Id"><DataField>Id</DataField></Field></Fields></DataSet></DataSets>
  <ReportSections><ReportSection><Body><ReportItems><Textbox Name="T1"><Paragraphs><Paragraph><TextRuns><TextRun><Value>${text}</Value></TextRun></TextRuns></Paragraph></Paragraphs></Textbox></ReportItems></Body></ReportSection></ReportSections>
  <ReportParameters><ReportParameter Name="start"><DataType>DateTime</DataType><Prompt>${prompt}</Prompt></ReportParameter></ReportParameters>
  <EmbeddedImages><EmbeddedImage Name="Logo"><MIMEType>image/png</MIMEType><ImageData>${image}</ImageData></EmbeddedImage></EmbeddedImages>
</Report>`;
const changes = (a, b) => compareRdl(a, b).map(c => `${c.kind} ${c.item}`);

test('every kind of change to a paginated report is listed', () => {
	const after = rdl({ sql: 'SELECT 2', prompt: 'Since', image: 'd29ybGQ=', text: 'Sum' });
	assert.deepEqual(changes(rdl(), after).sort(), ['changed Textbox T1', 'changed dataset Orders', 'changed image Logo', 'changed parameter start']);
	assert.notEqual(normalized(rdl()), normalized(after));
});

test('what a deploy sets per environment is not a change', () => {
	const other = rdl({ db: 'app_production' }).replace(/\n/g, '\r\n');
	assert.deepEqual(changes(rdl(), other), []);
	assert.equal(normalized(rdl()), normalized(other));
});

test('an unpacked image equals the same image packed', () => {
	const unpacked = rdl().replace('aGVsbG8=', 'images:Logo-2cf24dba5f.png'); // sha256 of "hello"
	assert.equal(normalized(rdl()), normalized(unpacked));
});

test('a second, unrelated database is found before a deploy repoints it', () => {
	const source = s => `<DataSource Name="DS2"><ConnectionProperties><ConnectString>${s}</ConnectString></ConnectionProperties></DataSource>`;
	const known = ['app_dev', 'app_production'];
	assert.deepEqual(otherDatabases(rdl({ second: source('Data Source=s;Initial Catalog=hr_dev') }), known), ['hr_dev']);
	assert.deepEqual(otherDatabases(rdl({ second: source('Data Source=s;Database=hr_dev') }), known), ['hr_dev']);
	assert.deepEqual(otherDatabases(rdl({ second: source('Data Source=s;Initial Catalog=APP_PRODUCTION') }), known), []);
	assert.deepEqual(otherDatabases(rdl({ second: source('Dsn=files') }), known), []);
	assert.deepEqual(otherDatabases(rdl({ db: 'my_copy' }), known), []);
});

const part = (path, text) => ({ path, payload: Buffer.from(text).toString('base64') });
const report = ({ measure = 'SUM(Sales[Amount])', field = 'Amount', role = 'x' } = {}) => ({
	model: [
		part('definition/tables/Sales.tmdl', `table Sales\n\tmeasure Total = ${measure}\n\n\tcolumn Amount\n\t\tdataType: double\n`),
		part('definition/roles/Org.tmdl', `role Org\n\ttablePermission Sales = ${role}\n`),
	],
	report: [part('definition/pages/p1/page.json', '{"displayName":"Overview"}'),
		part('definition/pages/p1/visuals/v1/visual.json', JSON.stringify({ visual: { visualType: 'card', query: { queryState: { Values: { projections: [{ field: { Column: { Expression: { SourceRef: { Entity: 'Sales' } }, Property: field } } }] } } } } }))],
});

test('changes to a Power BI measure, visual and security role are listed, and nothing else', () => {
	assert.deepEqual(compareDefinitions(report(), report()), []);
	assert.deepEqual(compareDefinitions(report(), report({ measure: 'COUNT(Sales[Amount])', field: 'Units', role: 'y' })).map(c => `${c.kind} ${c.item}`),
		['changed Sales: measure Total', 'changed security role Org', 'changed page "Overview", card v1']);
});

test('a changed filter or position of an older-format visual is listed', () => {
	const legacy = v => ({ model: [], report: [part('report.json', JSON.stringify({ sections: [{ displayName: 'P', visualContainers: [{ x: 0, filters: '[]', query: 'cached', config: '{"name":"v1","singleVisual":{"visualType":"card"}}', ...v }] }] }))] });
	for (const v of [{ filters: '[{"Region":"East"}]' }, { x: 500 }])
		assert.deepEqual(compareDefinitions(legacy(), legacy(v)).map(c => `${c.kind} ${c.item}`), ['changed page "P", card v1']);
	assert.deepEqual(compareDefinitions(legacy(), legacy({ query: 'other cache' })), []);
});

test('changes to any other model file are listed, except generated synonyms', () => {
	const changed = (path, a, b) => compareDefinitions({ report: [], model: [part(path, a)] }, { report: [], model: [part(path, b)] }).map(c => `${c.kind} ${c.item}`);
	for (const f of ['perspectives/P.tmdl', 'functions.tmdl']) assert.deepEqual(changed('definition/' + f, 'a', 'b'), ['changed ' + f]);
	assert.deepEqual(changed('definition/tables/T.tmdl', '/// old\ntable T\n\tcolumn A\n', '/// new\ntable T\n\tcolumn A\n'), ['changed T: properties']);
	const culture = (synonym, caption) => `cultureInfo en-US\r\n\r\n\tlinguisticMetadata =\r\n\t\t\t{ "${synonym}" }\r\n\t\tcontentType: json\r\n\r\n\ttranslations\r\n\t\tcaption: ${caption}\r\n`;
	assert.deepEqual(changed('definition/cultures/en-US.tmdl', culture('x', 'A'), culture('y', 'A')), []);
	assert.deepEqual(changed('definition/cultures/en-US.tmdl', culture('x', 'A'), culture('x', 'B')), ['changed cultures/en-US.tmdl']);
});
