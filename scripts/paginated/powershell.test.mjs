// node --test. The PowerShell scripts: report validation and image unpacking. Skipped without PowerShell.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ps = process.platform === 'win32' ? 'powershell' : 'pwsh';
const skip = spawnSync(ps, ['-NoProfile', '-Command', 'exit 0']).status !== 0 && 'needs PowerShell';
const run = (script, ...args) => spawnSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(import.meta.dirname, '..', script), ...args], { encoding: 'utf8' });
const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

test('a Lookup into another dataset is valid, a wrong field is not', { skip }, t => {
	const dir = temp(t);
	// A namespace without a schema, so only the references are checked.
	const check = expression => {
		const file = path.join(dir, 'r.rdl');
		fs.writeFileSync(file, `<Report xmlns="urn:test"><DataSets><DataSet Name="Work"><Fields><Field Name="AssetId"/></Fields></DataSet><DataSet Name="Assets"><Fields><Field Name="Id"/><Field Name="Title"/></Fields></DataSet></DataSets>
			<Tablix Name="T"><Value>${expression}</Value><DataSetName>Work</DataSetName></Tablix></Report>`);
		return run('paginated/Test-Rdl.ps1', '-Path', file).stdout;
	};
	assert.match(check('=Lookup(CStr(Fields!AssetId.Value) &amp; ")", Fields!Id.Value, Fields!Title.Value, "Assets")'), /^PASS .*no schema here for urn:test/);
	assert.match(check('=Lookup(Fields!AssetId.Value, Fields!Id.Value, Fields!Title.Value, "Assets") &amp; Fields!Title.Value'), /^FAIL[\s\S]*Field 'Title' used in T/);
});

test('unpacking keeps an image apart from a swapped one with the same name', { skip }, t => {
	const dir = temp(t), images = path.join(dir, 'images'), rdl = path.join(dir, 'r.rdl');
	fs.mkdirSync(images);
	fs.writeFileSync(path.join(images, 'Logo-2cf24dba5f.png'), 'new logo'); // sha256 of "hello", overwritten
	const packed = '<EmbeddedImage Name="Logo"><MIMEType>image/png</MIMEType><ImageData>aGVsbG8=</ImageData></EmbeddedImage>'; // hello
	fs.writeFileSync(rdl, packed);
	run('images/Unpack-RdlImages.ps1', '-Path', rdl, '-ImagesDir', images);
	assert.match(fs.readFileSync(rdl, 'utf8'), /images:Logo-2-2cf24dba5f\.png/);
	run('images/Pack-RdlImages.ps1', '-Path', rdl, '-ImagesDir', images);
	assert.equal(fs.readFileSync(rdl, 'utf8'), packed);
	assert.equal(fs.readFileSync(path.join(images, 'Logo-2-2cf24dba5f.png'), 'utf8'), 'hello');
	assert.equal(fs.readFileSync(path.join(images, 'Logo-2cf24dba5f.png'), 'utf8'), 'new logo');
});
