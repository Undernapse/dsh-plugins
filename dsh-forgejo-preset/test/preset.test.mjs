import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const patchPath = path.join(packageDir, 'cordis.patch.yml');
const patch = readFileSync(patchPath, 'utf8');

/** Read one packaged file. */
function read(relative) {
	return readFileSync(path.join(packageDir, relative), 'utf8');
}

/** Every file in the package, skipping node_modules and this check's own list. */
function packageFiles(dir = packageDir, prefix = '') {
	const found = [];
	for (const entry of readdirSync(path.join(dir), { withFileTypes: true })) {
		if (entry.name === 'node_modules' || entry.name === '.git') continue;
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) found.push(...packageFiles(path.join(dir, entry.name), relative));
		else found.push(relative);
	}
	return found;
}

/**
 * Plugin identities a patch declares, as `id -> name` for every entry row,
 * including rows nested inside `group: true` lists. Text-based on purpose: the
 * package has no dependencies, and this only ever compares two files written in
 * the same shape.
 * @param {string} source YAML text of a preset patch
 * @returns {Map<string, string>}
 */
function pluginRows(source) {
	const lines = source.split('\n');
	const start = lines.findIndex(line => /^\s*plugins:\s*$/.test(line));
	assert.ok(start >= 0, 'patch declares a plugins list');
	const rows = new Map();
	let pending = null;
	let lastId = null;
	for (const line of lines.slice(start + 1)) {
		if (line.trim() === '') continue;
		const id = line.match(/^\s*- id:\s*(\S+)\s*$/);
		if (id) {
			lastId = id[1];
			rows.set(lastId, undefined);
			pending = lastId;
			continue;
		}
		const name = line.match(/^\s*name:\s*(.+?)\s*$/);
		if (name && pending) {
			rows.set(pending, name[1].replaceAll(/^['"]|['"]$/g, ''));
			pending = null;
		}
	}
	return rows;
}

/**
 * The shipped standard preset, when this machine's DSH installation is
 * reachable: `DSH_INSTALL_DIR` names the CLI package directory for a Desktop or
 * npm install and for a source launch, so the bundle resolves as a sibling of
 * the CLI package, exactly as the Loader does. `DSH_STANDARD_PRESET` overrides
 * it with an explicit file. Both are absent on public CI, where the comparison
 * is skipped rather than silently vacuous — the next test refuses a set
 * `DSH_INSTALL_DIR` whose preset cannot be reached.
 */
function shippedStandard() {
	const candidates = [process.env.DSH_STANDARD_PRESET];
	if (process.env.DSH_INSTALL_DIR) {
		try {
			const requireFrom = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'index.js'));
			const packageDir = path.dirname(requireFrom.resolve('@deepseek-ai/dsh-web-app/package.json'));
			candidates.push(path.join(packageDir, 'presets', 'standard.patch.yml'));
		} catch {}
	}
	for (const candidate of candidates.filter(Boolean)) {
		if (existsSync(candidate)) return { path: candidate, source: readFileSync(candidate, 'utf8') };
	}
	return null;
}

test('the drift comparison has an anchor whenever an installation is named', () => {
	if (!process.env.DSH_INSTALL_DIR && !process.env.DSH_STANDARD_PRESET) return;
	const shipped = shippedStandard();
	if (!shipped) {
		// Inside the Desktop app's ASAR, a plain Node cannot read the archive, so
		// this case is a limitation of the runtime, not a missing installation.
		if (!process.versions.electron && String(process.env.DSH_INSTALL_DIR).includes('.asar')) return;
		assert.fail('an installation is named, but the shipped standard preset is unreachable');
	}
	assert.ok(shipped);
	assert.match(shipped.source, /- id: preset-standard/, 'the anchor is a preset declaration');
});

test('declares one agent preset row following the preset-<id> convention', () => {
	assert.equal((patch.match(/^- insert:/gm) ?? []).length, 1, 'exactly one insert layer');
	assert.match(patch, /^ {4}- id: preset-forgejo$/m);
	assert.match(patch, /^ {6}name: '@deepseek-ai\/dsh-agent-preset'$/m);
	assert.match(patch, /^ {8}id: forgejo$/m, 'config.id matches the preset- row id');
	assert.match(patch, /^ {8}name: Forgejo$/m);
	assert.match(patch, /^ {8}order: \d+$/m, 'roster order is declared');
	assert.match(patch, /^ {8}description: >-/m, 'the roster entry explains itself');
});

test('mounts the Forgejo MCP server with lazy loading and area caps', () => {
	const rows = pluginRows(patch);
	assert.equal(rows.get('mcp-forgejo'), '@deepseek-ai/dsh-mcp-client');
	assert.match(patch, /^ {14}serverName: forgejo$/m, 'serverName namespaces the tool names');
	assert.match(patch, /^ {14}transport: stdio$/m);
	assert.match(patch, /FORGEJO_LAZY_TOOLS: 'true'/, 'starts at one tool, not 457');
	assert.match(patch, /FORGEJO_DISABLED_AREAS: '([a-z,-]+)'/, 'areas are capped');
	const disabled = patch.match(/FORGEJO_DISABLED_AREAS: '([a-z,-]+)'/)[1].split(',');
	for (const area of disabled) {
		assert.ok(
			['repository', 'repo-settings', 'issues', 'pull-requests', 'organizations', 'users', 'actions', 'packages', 'admin'].includes(area),
			`${area} is a real area: an unknown name stops the server at startup`
		);
	}
	const env = patch.match(/^ {14}env:\n([\s\S]*)$/m);
	assert.ok(env, 'the row declares env');
	assert.deepEqual(
		[...env[1].matchAll(/^ {16}([A-Z_]+):/gm)].map(match => match[1]),
		['FORGEJO_LAZY_TOOLS', 'FORGEJO_DISABLED_AREAS'],
		'env sets the two server knobs and nothing else'
	);
	assert.doesNotMatch(env[1], /FORGEJO_(TOKEN|URL)/, 'the row carries no endpoint or secret');
});

test('resolves the server without a personal absolute path', () => {
	const command = patch.match(/^ {14}command: (.+)$/m);
	assert.ok(command, 'the row declares command');
	assert.match(command[1], /^!!js /, 'command comes from the Loader environment');
	assert.match(command[1], /FORGEJO_MCP_LAUNCH/, 'overridable by env');
	assert.match(command[1], /forgejo-mcp-launch/, 'with a PATH-resolved default');
});

test('keeps the bundled skill directory resolvable without failing activation', () => {
	const block = patch.match(/customSkillDirs:\n([\s\S]*?)\n {10}- id: tool-skill/);
	assert.ok(block, 'customSkillDirs is declared before the next row');
	assert.match(block[1], /!!js/, 'resolved by the Loader');
	assert.match(block[1], /try/, 'resolution is guarded');
	assert.match(block[1], /return \[\];\s*\}\)\(\)/, 'falls back to no custom skill dirs');
	assert.match(block[1], /DSH_INSTALL_DIR/, 'falls back to the installation anchor');
});

test('preset plugin list matches the shipped standard preset', () => {
	const shipped = shippedStandard();
	if (!shipped) return; // Public CI has no DSH installation to compare against.
	const upstream = pluginRows(shipped.source);
	const local = pluginRows(patch);
	const added = [...local.keys()].filter(id => !upstream.has(id));
	const removed = [...upstream.keys()].filter(id => !local.has(id));
	const renamed = [...upstream].filter(([id, name]) => local.has(id) && local.get(id) !== name);
	assert.deepEqual(added, ['mcp-forgejo'], 'this preset adds only the MCP row');
	assert.deepEqual(removed, [], `${shipped.path}: copy new standard rows into this preset`);
	assert.deepEqual(renamed, [], `${shipped.path}: plugin packages renamed since this copy`);
});

test('packages no credential or machine-specific path', () => {
	for (const file of packageFiles()) {
		if (file.startsWith('test/')) continue;
		const source = readFileSync(path.join(packageDir, file), 'utf8');
		assert.doesNotMatch(source, /\/Users\/|\/home\/|[A-Z]:\\/, `${file} holds a personal absolute path`);
		assert.doesNotMatch(source, /\bBearer\s|eyJ[A-Za-z0-9_-]{16,}/, `${file} holds a credential`);
		assert.doesNotMatch(source, /nietsnie|undernapse\.com/, `${file} holds a private hostname or account`);
	}
});

test('declares the display metadata and icon the plugin manager reads', () => {
	const en = JSON.parse(read('locale/en.json'));
	assert.ok(en.meta?.title && en.meta.description, 'meta.title and meta.description exist');
	assert.equal(en.meta.title, 'Forgejo preset', 'English titles are sentence case');
	assert.equal(en.meta.detail, undefined, 'no detail document without a feature image');
	assert.ok(en.meta.description.length > 200, 'the description explains the capability and its cost');
	assert.ok(en.meta.description.includes('preset'), 'the description says how to use it');

	const manifest = JSON.parse(read('package.json'));
	assert.deepEqual(manifest.exports['./locale/*.json'], './locale/*.json');
	assert.deepEqual(manifest.exports['./icon'], './icon.svg');
	assert.ok(manifest.files.includes('cordis.patch.yml'), 'the patch is packaged');
	assert.ok(manifest.dsh.bundle.patch === './cordis.patch.yml');

	const icon = readFileSync(path.join(packageDir, 'icon.svg'));
	assert.ok(icon.length < 256 * 1024, 'icon stays under the size limit');
	const svg = icon.toString('utf8');
	assert.match(svg, /^<svg\b[^>]*viewBox="/, 'icon declares a viewBox');
	assert.doesNotMatch(svg, /<(text|style|script|foreignObject)\b/, 'icon carries no text or script');
});

test('documents the change in the package README', () => {
	const readme = read('README.md');
	assert.ok(statSync(patchPath).size > 0);
	for (const heading of ['## Install', '## Use', '## Limitations']) {
		assert.ok(readme.includes(heading), `README has ${heading}`);
	}
	assert.match(readme, /457/, 'README states the measured tool count');
});
