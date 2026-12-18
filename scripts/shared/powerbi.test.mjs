// node --test. What a push sends and what counts as a change.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readParts, sameParts, writeParts } from './powerbi.mjs';
import { gitDiff } from './util.mjs';

const part = (p, text) => ({ path: p, payload: Buffer.from(text).toString('base64') });

test("a downloaded copy equals itself, and Power BI Desktop's own files are neither compared nor sent", t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const published = [part('.platform', '{}'), part('definition.pbism', '{}'), part('.pbi/editorSettings.json', '{}')];
	writeParts(dir, published);
	fs.writeFileSync(path.join(dir, '.pbi', 'cache.abf'), 'data');
	fs.writeFileSync(path.join(dir, '.pbi', 'localSettings.json'), '{}');
	assert.deepEqual(readParts(dir).map(p => p.path).sort(), ['.pbi/editorSettings.json', 'definition.pbism']);
	assert.ok(sameParts(published, readParts(dir)));
	fs.writeFileSync(path.join(dir, 'definition.pbism'), '{"a":1}');
	assert.ok(!sameParts(published, readParts(dir)));
});

test('a diff is complete, and a git that cannot run is an error instead of "no differences"', () => {
	assert.equal(gitDiff({ 'a/b.txt': 'x\n' }, { 'a/b.txt': 'x\n' }), '');
	const big = c => Array.from({ length: 40000 }, (_, i) => `${c} ${i} xxxxxxxxxxxxxxxxxxxx`).join('\n');
	assert.ok(gitDiff({ f: big('a') }, { f: big('b') }).includes('+b 39999 '));
	const { PATH } = process.env;
	process.env.PATH = os.tmpdir();
	try { assert.throws(() => gitDiff({ f: 'a' }, { f: 'b' }), /git diff failed/); } finally { process.env.PATH = PATH; }
});
