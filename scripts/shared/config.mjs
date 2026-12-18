// Settings: everything specific to your Power BI tenant, databases and reports. They come from .env in
// the repo folder (gitignored; .env.example lists them all) or from real environment variables, which win.
//
// To keep several clients apart, give each a profile instead: profiles/<name>/ with its own .env and
// powerbi_files. relay --profile <name> (or POWERRELAY_PROFILE) picks one. Once there are profiles, one
// must be picked and ./.env is ignored, so nothing runs against a client by default.

import fs from 'fs';
import path from 'path';
import { parseEnv } from 'util';

export const repoDir = path.resolve(import.meta.dirname, '..', '..');
const profilesDir = path.join(repoDir, 'profiles');
const profiles = fs.existsSync(profilesDir) ? fs.readdirSync(profilesDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) : [];
export const profile = process.env.POWERRELAY_PROFILE;
// Where this run's .env and powerbi_files are.
export const homeDir = profile ? path.join(profilesDir, profile) : repoDir;

export function checkProfile() {
	if (profile ? !profiles.includes(profile) : profiles.length)
		fail(`${profile ? `No profile named "${profile}"` : 'Pick a profile with --profile <name> or POWERRELAY_PROFILE'}. Profiles: ${profiles.join(', ') || 'none (see README.md)'}`);
}

if (profile) {
	checkProfile();
	const file = path.join(homeDir, '.env');
	if (!fs.existsSync(file)) fail(`${file} not found. Copy .env.example there and fill it in.`);
	// The profile's own values win over the shell's, which may belong to another client.
	delete process.env.POWERRELAY_FILES;
	Object.assign(process.env, parseEnv(fs.readFileSync(file, 'utf8')));
} else if (!profiles.length && fs.existsSync(path.join(repoDir, '.env'))) process.loadEnvFile(path.join(repoDir, '.env'));

export function fail(msg) {
	console.error('ERROR: ' + msg);
	process.exit(1);
}

// A setting the command can't run without.
export function need(name) {
	checkProfile();
	return process.env[name] || fail(`${name} is not set. Add it to ${path.join(homeDir, '.env')} (see .env.example).`);
}

function json(name) {
	try { return JSON.parse(process.env[name] || '{}'); }
	catch (e) { return fail(`${name} is not valid JSON: ${e.message}`); }
}

// { name: { workspace, database, customer, org?, server? } } in Deployment Pipeline order.
export const environments = json('ENVIRONMENTS');
// "customer" has no default: it is what keeps relay push out of customer environments.
for (const [name, e] of Object.entries(environments))
	if (!e.workspace || !e.database || typeof e.customer !== 'boolean') fail(`ENVIRONMENTS: "${name}" needs "workspace", "database" and "customer" (true or false).`);

export function environment(name) {
	need('ENVIRONMENTS');
	return Object.hasOwn(environments, name) ? environments[name] : fail(`Unknown environment "${name}". Options: ${Object.keys(environments).join(', ')}`);
}

// The database server an environment's reports read: its own "server", else DB_SERVER.
export const serverOf = name => environment(name).server || need('DB_SERVER');

// Reports whose names start with <client>_ live in that client's own workspaces: { client: { env: workspace id } }.
export const clientWorkspaces = json('CLIENT_WORKSPACES');

// Where a paginated report lives in an environment: the client's own workspace if it has one there, else
// the pipeline workspace. `shared` marks a client's report that would land in a workspace every customer uses.
export function workspaceOf(report, env) {
	const e = environment(env);
	const client = Object.keys(clientWorkspaces).filter(c => report.toLowerCase().startsWith(c.toLowerCase() + '_')).sort((a, b) => b.length - a.length)[0];
	const own = client && clientWorkspaces[client][env];
	return { workspace: own || e.workspace, client, own: !!own, shared: !!client && !own && e.customer };
}

// Reports that live only in the first environment and are never deployed to another one.
export const devOnly = (process.env.DEV_ONLY_REPORTS || '').split(',').map(s => s.trim()).filter(Boolean);
// The semantic model parameters that deployment rules set per environment, if your models have them.
export const databaseParam = process.env.DATABASE_PARAMETER, serverParam = process.env.SERVER_PARAMETER;

// For RdlPreview.exe, which reads it from RDLPREVIEW_CONN. An environment with its own server needs its own
// DB_CONNECTION_<NAME>, so a preview can't quietly read another environment's server.
const connectionFor = env => {
	const own = `DB_CONNECTION_${env.toUpperCase().replace(/\W/g, '_')}`;
	return need(environment(env).server || process.env[own] ? own : 'DB_CONNECTION');
};
export const previewConnection = env => `${connectionFor(env).replace(/;\s*$/, '')};Database=${environment(env).database};ApplicationIntent=ReadOnly;Application Name=RdlPreview (read-only)`;
