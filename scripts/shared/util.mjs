// Small helpers used by several commands.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { parseArgs } from 'util';

import { fail } from './config.mjs';

// The command line. Stops on an option it doesn't know or one without its value, because ignoring a
// mistyped --only would change everything.
export function readArgs(options) {
	try { return parseArgs({ options, allowPositionals: true }); }
	catch (e) { return fail(e.message); }
}

// Runs work(item) for every item, three at a time.
export async function inParallel(items, work) {
	const queue = [...items];
	await Promise.all(Array.from({ length: 3 }, async () => { while (queue.length) await work(queue.shift()); }));
}

export const unq = s => s.trim().replace(/^'(.*)'$/, '$1').replace(/''/g, "'"); // TMDL name
export const safe = s => s.replace(/[<>:"/\\|?*]/g, '_'); // file name

// `git diff` between two sets of files, { 'path': text or Buffer }, with paths shown under base/ and head/.
// Throws if git fails: an empty answer means "no differences".
export function gitDiff(base, head, ...args) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-diff-'));
	try {
		for (const [side, files] of Object.entries({ base, head })) {
			fs.mkdirSync(path.join(tmp, side));
			for (const [f, content] of Object.entries(files)) {
				const out = path.join(tmp, side, ...f.split('/'));
				fs.mkdirSync(path.dirname(out), { recursive: true });
				fs.writeFileSync(out, content);
			}
		}
		const r = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '--no-index', ...args, 'base', 'head'], { cwd: tmp, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
		// Exit code 1 means the files differ.
		if (r.error || ![0, 1].includes(r.status)) throw new Error(`git diff failed: ${r.error?.message || r.stderr.trim()}`);
		return r.stdout;
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}
