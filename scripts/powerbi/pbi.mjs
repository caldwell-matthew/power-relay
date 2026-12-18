// Power BI (.pbix) report tools. Only push writes anything, and only with --yes.
//
//   relay list --env <env|all>                       list the Power BI reports in a pipeline workspace, with
//                                                    their dataset and its owner
//   relay pull [report] --env <env|all>              download the published .pbix (every report if none is named)
//                                                    into visual-reports\<env>\<name>.pbix (the one before moves to its backups\)
//   relay get <report> --env <env>                   save the published report (PBIR) and its semantic model (TMDL)
//                                                    as editable text in visual-reports\<env>\<report>\ (an edited copy already
//                                                    there moves to backups\)
//   relay push <report> [--env <env>] [--yes]        upload that text back to the workspace it came from:
//                                                    a dry run showing the diff against what's published, unless
//                                                    --yes. Then refreshes the dataset. What was published is kept in
//                                                    backups\. Refuses customer environments.
//   relay render <report> --env <env> [--as <org>]   has Power BI export the published report as PDF into
//                                                    visual-reports\<env>\previews\. --as views it as that org through row-level
//                                                    security. Read-only, but runs on capacity.
//
// <env> is one of the ENVIRONMENTS in .env.

import fs from 'fs';
import path from 'path';

import { visualDir } from '../shared/paths.mjs';
import { environment } from '../shared/config.mjs';
import {
	api, definitions, envs, fabricPost, fail, findReport, powerBiReports, readParts,
	refresh, renderPdf, sameParts, sentParts, setAside, stamp, textCopy, writeParts,
} from '../shared/powerbi.mjs';
import { gitDiff, inParallel, readArgs } from '../shared/util.mjs';

const mb = n => (n / 1048576).toFixed(1) + ' MB';

async function cmdList(env) {
	for (const e of envs(env)) {
		const reports = await powerBiReports(e);
		console.log(`\n${e}: ${reports.length} Power BI reports`);
		for (const r of reports) console.log(`  ${r.name.padEnd(45)} dataset owner: ${r.dataset?.configuredBy || '?'}`);
	}
}

async function cmdPull(name, env) {
	const jobs = [];
	for (const e of envs(env)) {
		const reports = (await powerBiReports(e)).filter(r => !name || r.name === name);
		if (name && !reports.length) console.log(`${e}: ${name} not found`);
		jobs.push(...reports);
	}
	const failed = [];
	let saved = 0;
	await inParallel(jobs, async r => {
		try {
			const pbix = await api(`groups/${r.ws}/reports/${r.id}/Export`, { raw: true });
			const out = path.join(visualDir, r.env, r.name + '.pbix');
			fs.mkdirSync(path.dirname(out), { recursive: true });
			if (fs.existsSync(out)) setAside(out);
			fs.writeFileSync(out, pbix);
			saved++;
			console.log(`  ${r.env.padEnd(10)} ${r.name.padEnd(45)} ${mb(pbix.length)}`);
		} catch (err) {
			failed.push(`${r.env} ${r.name}: ${err.message}`);
		}
	});
	console.log(`\nSaved ${saved} of ${jobs.length} into ${visualDir}`);
	if (failed.length) console.log('Failed:\n  ' + failed.join('\n  '));
	if (failed.length || name && !jobs.length) process.exitCode = 1;
}

async function cmdGet(name, env, pushed = false) {
	if (!name) fail('Usage: relay get <report> --env <env>');
	if (env === 'all') fail('get needs one --env');
	const [e] = envs(env);
	const r = await findReport(e, name);
	const { report, model } = await definitions(r);
	const dir = path.join(visualDir, e, name);
	// Never delete edits that were not pushed: only an identical copy is replaced in place.
	const same = (part, folder) => fs.existsSync(path.join(dir, folder)) && sameParts(part, readParts(path.join(dir, folder)));
	if (!pushed && fs.existsSync(dir) && !(same(report, name + '.Report') && same(model, name + '.SemanticModel'))) {
		console.log(`The copy that was there is different, so it was kept:\n  -> ${setAside(dir)}`);
	}
	for (const folder of ['.Report', '.SemanticModel']) fs.rmSync(path.join(dir, name + folder), { recursive: true, force: true });
	writeParts(path.join(dir, name + '.Report'), report);
	writeParts(path.join(dir, name + '.SemanticModel'), model);
	fs.writeFileSync(path.join(dir, name + '.pbip'), JSON.stringify({
		version: '1.0', artifacts: [{ report: { path: name + '.Report' } }], settings: { enableAutoRecovery: true },
	}, null, 2));
	// Where it came from, so a later push knows what it is replacing.
	fs.writeFileSync(path.join(dir, 'source.json'), JSON.stringify({
		env: e, workspaceId: r.ws, reportId: r.id, semanticModelId: r.datasetId, pulledAt: new Date().toISOString(),
	}, null, 2));
	console.log(`Saved ${name} from ${e} (${report.length} report files, ${model.length} model files)\n  -> ${dir}`);
}

async function cmdPush(name, env, yes) {
	if (!name) fail('Usage: relay push <report> [--env <env>] [--yes]');
	const dir = textCopy(name, env);
	const src = JSON.parse(fs.readFileSync(path.join(dir, 'source.json'), 'utf8'));
	if (environment(src.env).customer) fail(`${name} came from ${src.env}, a customer environment. relay push doesn't go there; use the deployment pipeline.`);
	const local = { report: path.join(dir, name + '.Report'), model: path.join(dir, name + '.SemanticModel') };

	// Show what would change, against what's published now.
	const published = await definitions({ ws: src.workspaceId, id: src.reportId, datasetId: src.semanticModelId });
	const files = parts => Object.fromEntries(sentParts(parts).map(p => [p.path, Buffer.from(p.payload, 'base64')]));
	const changed = [];
	for (const k of ['report', 'model']) {
		const mine = readParts(local[k]);
		if (sameParts(published[k], mine)) continue;
		changed.push(k);
		process.stdout.write(gitDiff(files(published[k]), files(mine), '--color=always'));
	}
	console.log(`\n${name} in ${src.env}: ${changed.length ? 'changes to the ' + changed.join(' and ') : 'no changes'}`);
	if (!changed.length) return;
	if (!yes) return console.log('Dry run. Add --yes to upload.');

	// Keep what is about to be replaced: someone may have edited it in Power BI since the get.
	const backup = path.join(path.dirname(dir), 'backups', `${name}_published_${stamp()}`);
	for (const k of ['report', 'model']) writeParts(path.join(backup, path.basename(local[k])), published[k]);
	console.log(`Backup of what was published: ${backup}`);

	if (changed.includes('model')) {
		process.stdout.write('Uploading semantic model... ');
		await fabricPost(`workspaces/${src.workspaceId}/semanticModels/${src.semanticModelId}/updateDefinition`, { definition: { parts: readParts(local.model) } });
		console.log('done');
		process.stdout.write('Refreshing dataset ');
		await refresh(src.workspaceId, src.semanticModelId, () => process.stdout.write('.')).catch(e => fail(`\nThe model was uploaded but not refreshed${changed.includes('report') ? ', and the report was not uploaded' : ''}: ${e.message}`));
		console.log(' done');
	}
	if (changed.includes('report')) {
		process.stdout.write('Uploading report... ');
		await fabricPost(`workspaces/${src.workspaceId}/reports/${src.reportId}/updateDefinition`, { definition: { parts: readParts(local.report) } })
			.catch(e => fail(`\nThe report was not uploaded${changed.includes('model') ? ', but the model was' : ''}: ${e.message}`));
		console.log('done');
	}
	// Power BI normalizes what it stores (TMDL property order, whitespace), so take its copy back.
	await cmdGet(name, src.env, true);
}

async function cmdRender(name, env, org) {
	if (!name || !env || env === 'all') fail('Usage: relay render <report> --env <env> [--as <org>]');
	const [e] = envs(env);
	const r = await findReport(e, name);
	process.stdout.write(`Rendering ${name} in ${e}${org ? ' as ' + org : ''}... `);
	const pdf = await renderPdf(r, org);
	const out = path.join(visualDir, e, 'previews', `${name}_${e}${org ? '_' + org : ''}_${stamp()}.pdf`);
	fs.mkdirSync(path.dirname(out), { recursive: true });
	fs.writeFileSync(out, pdf);
	console.log('done\n  -> ' + out);
}

const { values: { env, as: asOrg, yes }, positionals: [cmd, arg, extra] } = readArgs({ env: { type: 'string' }, as: { type: 'string' }, yes: { type: 'boolean' } });
if (extra) fail(`Unexpected "${extra}". Put quotes around a report name with spaces.`);
if (cmd === 'list') await cmdList(env);
else if (cmd === 'pull') await cmdPull(arg, env);
else if (cmd === 'get') await cmdGet(arg, env);
else if (cmd === 'push') await cmdPush(arg, env, yes);
else if (cmd === 'render') await cmdRender(arg, env, asOrg);
else console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 19).join('\n'));
