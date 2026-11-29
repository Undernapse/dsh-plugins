import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
	Continues,
	DEFAULTS,
	PERMANENT_CODES,
	Pending,
	interruptionFromTail,
	isHopeless,
	isResumable,
	probeDelay,
	resolveConfig,
	routeKey,
	watchLimit
} from '../lib/watch.js';

test('every omitted setting falls back to its default', () => {
	assert.deepEqual(resolveConfig(), DEFAULTS);
	assert.deepEqual(resolveConfig(undefined), DEFAULTS);
	// A profile patch replaces the whole config map, so a partial one must
	// still mean "default" for the keys it omits.
	const partial = resolveConfig({ maxProbes: 7 });
	assert.equal(partial.maxProbes, 7);
	assert.equal(partial.initialProbeDelayMs, DEFAULTS.initialProbeDelayMs);
	assert.deepEqual(partial.resumeCodes, DEFAULTS.resumeCodes);
});

test('a bad setting is reported instead of silently changing behaviour', () => {
	assert.throws(() => resolveConfig({ maxProbes: -1 }), /"maxProbes" must be a non-negative integer/);
	assert.throws(() => resolveConfig({ probeTimeoutMs: 0 }), /"probeTimeoutMs" must be a positive integer/);
	assert.throws(() => resolveConfig({ probeText: '  ' }), /"probeText" must be a non-empty string/);
	assert.throws(() => resolveConfig({ sweepOnStart: 'yes' }), /"sweepOnStart" must be a boolean/);
	assert.throws(() => resolveConfig({ maxProbeDelayMs: 10, initialProbeDelayMs: 100 }), /at least "initialProbeDelayMs"/);
	assert.throws(() => resolveConfig({ resumeCodes: [] }), /non-empty array of failure codes/);
	assert.throws(() => resolveConfig({ resumeCodes: ['TIMEOUT', 'TIMEOUT'] }), /lists a code twice/);
	assert.throws(() => resolveConfig(null), /must be a mapping/);
});

test('the resolved policy cannot be changed afterwards', () => {
	const policy = resolveConfig({ resumeCodes: ['TIMEOUT'] });
	assert.throws(() => { policy.maxProbes = 99; }, TypeError);
	assert.throws(() => { policy.resumeCodes.push('SERVER'); }, TypeError);
});

test('the continuable failures are watched and permanent ones are not', () => {
	const policy = resolveConfig();
	for (const code of ['TIMEOUT', 'TRANSPORT', 'SERVER', 'RATE_LIMIT', 'STREAM_CLOSED', 'EMPTY_RESPONSE']) {
		assert.equal(isResumable(policy, { code }), true, code);
	}
	// `MALFORMED_RESPONSE` is deliberately absent: the Harness offers no
	// Continue for it, so a resume would be rejected by the controller.
	for (const code of ['MALFORMED_RESPONSE', 'AUTH', 'INVALID_REQUEST', 'QUOTA', 'ABORTED']) {
		assert.equal(isResumable(policy, { code }), false, code);
	}
	assert.equal(isResumable(policy, undefined), false);
});

test('a permanent code stays out even when a user adds it to the list', () => {
	for (const code of PERMANENT_CODES) {
		assert.equal(isResumable(resolveConfig({ resumeCodes: [code] }), { code }), false, code);
	}
});

test('a probe failure decides whether waiting can still help', () => {
	const policy = resolveConfig();
	// Transient: keep probing.
	for (const code of ['TIMEOUT', 'TRANSPORT', 'SERVER', 'RATE_LIMIT']) {
		assert.equal(isHopeless(policy, { code }), false, code);
	}
	// Permanent or unknown: another probe cannot change the answer.
	for (const code of ['AUTH', 'NO_ADAPTER', 'UNKNOWN_MODEL', 'SOMETHING_NEW']) {
		assert.equal(isHopeless(policy, { code }), true, code);
	}
	assert.equal(isHopeless(policy, undefined), false);
});

test('the route key is injective, even for ids containing separators', () => {
	assert.equal(routeKey('p', 'm'), routeKey('p', 'm'));
	assert.notEqual(routeKey('p', 'm'), routeKey('p', 'other'));
	assert.notEqual(routeKey('p', 'm'), routeKey('other', 'm'));
	// A provider or model id containing the joining character cannot collide.
	assert.notEqual(routeKey('p\u0000m', 'x'), routeKey('p', 'm\u0000x'));
	assert.notEqual(routeKey('p', 'm\u0000x'), routeKey('p', 'm', 'x'));
});

test('the probe backoff doubles up to the cap', () => {
	const policy = resolveConfig({ initialProbeDelayMs: 100, maxProbeDelayMs: 500 });
	assert.deepEqual([1, 2, 3, 4].map(n => probeDelay(policy, n)), [100, 200, 400, 500]);
	// A first probe may be immediate.
	assert.equal(probeDelay(resolveConfig({ initialProbeDelayMs: 0 }), 1), 0);
});

test('watching stops on the probe count or the time window', () => {
	const policy = resolveConfig({ maxProbes: 3, maxProbeWaitMs: 1000 });
	assert.equal(watchLimit(policy, { probes: 0, startedAt: 0 }, 0), undefined);
	assert.equal(watchLimit(policy, { probes: 3, startedAt: 0 }, 10), '3 probes');
	assert.equal(watchLimit(policy, { probes: 1, startedAt: 0 }, 1000), '1000 ms');
	assert.equal(watchLimit(resolveConfig({ maxProbeWaitMs: 0 }), { probes: 1, startedAt: 0 }, 1e9), undefined);
});

test('conversations group by route, and one drain takes the whole group', () => {
	const pending = new Pending();
	const first = pending.record({ sessionId: 'a', provider: 'p', model: 'm', failureSeq: 5, since: 0 });
	assert.deepEqual(first, { key: routeKey('p', 'm'), isNewRoute: true });
	assert.equal(pending.record({ sessionId: 'b', provider: 'p', model: 'm', failureSeq: 9, since: 0 }).isNewRoute, false);
	assert.equal(pending.record({ sessionId: 'c', provider: 'p', model: 'other', failureSeq: 2, since: 0 }).isNewRoute, true);
	assert.equal(pending.size(routeKey('p', 'm')), 2);
	assert.equal(pending.total, 3);

	const drained = pending.drain(routeKey('p', 'm'));
	assert.deepEqual(drained.map(entry => entry.sessionId).sort(), ['a', 'b']);
	assert.equal(pending.size(routeKey('p', 'm')), 0);
	// The same route re-arms from scratch after being drained.
	assert.equal(pending.record({ sessionId: 'd', provider: 'p', model: 'm', failureSeq: 1, since: 0 }).isNewRoute, true);
	assert.equal(pending.total, 2);
});

test('a conversation that fails again keeps only its newest failure', () => {
	const pending = new Pending();
	pending.record({ sessionId: 'a', provider: 'p', model: 'm', failureSeq: 5, since: 0 });
	pending.record({ sessionId: 'a', provider: 'p', model: 'other', failureSeq: 8, since: 1 });
	assert.equal(pending.size(routeKey('p', 'm')), 0, 'the old route no longer lists it');
	assert.equal(pending.get('a').failureSeq, 8);
	assert.equal(pending.get('a').model, 'other');
	assert.equal(pending.total, 1);
});

test('dropping and reading one conversation', () => {
	const pending = new Pending();
	pending.record({ sessionId: 'a', provider: 'p', model: 'm', failureSeq: 5, since: 0 });
	assert.equal(pending.drop('a'), true);
	assert.equal(pending.drop('a'), false);
	assert.deepEqual(pending.keys(), []);
	assert.equal(pending.get('a'), undefined);
});

/**
 * Read the `config` block of the shipped patch.
 *
 * The file is small and regular, so the test parses the shape it actually uses
 * — scalars and one string list — instead of taking a YAML dependency.
 * @param {string} text - patch source.
 * @returns {Record<string, unknown>} the configured values.
 */
function patchConfig(text) {
	const values = {};
	let listKey;
	for (const line of text.split('\n')) {
		const item = /^\s{10}- (\S+)$/.exec(line);
		if (item !== null && listKey !== undefined) {
			values[listKey].push(item[1]);
			continue;
		}
		const entry = /^\s{8}([A-Za-z]+):\s*(.*)$/.exec(line);
		if (entry === null) continue;
		const [, key, raw] = entry;
		if (raw === '') {
			listKey = key;
			values[key] = [];
			continue;
		}
		listKey = undefined;
		// YAML wraps some scalars in single quotes; `''` is the empty string.
		const scalar = raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1) : raw;
		values[key] = scalar === 'true' ? true : scalar === 'false' ? false : /^\d+$/.test(scalar) ? Number(scalar) : scalar;
	}
	return values;
}

test('the shipped patch defaults are valid and match the code', async () => {
	const { readFile } = await import('node:fs/promises');
	const text = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
	const configured = patchConfig(text);
	// A profile row that silently dropped or renamed a key would keep working
	// with a default the README no longer describes; this keeps them identical.
	assert.deepEqual(configured, { ...DEFAULTS });
	assert.deepEqual(resolveConfig(configured), DEFAULTS);
});

test('a conversation is continued a limited number of times inside the window', () => {
	const policy = resolveConfig({ maxResumesPerSession: 2, sessionResumeWindowMs: 1000 });
	const continues = new Continues(policy);
	assert.deepEqual(continues.allow('a', 0), { allowed: true, used: 0 });
	continues.spend('a', 0);
	continues.spend('a', 10);
	assert.deepEqual(continues.allow('a', 20), { allowed: false, used: 2 });
	// Past the window the conversation is eligible again.
	assert.deepEqual(continues.allow('a', 1020), { allowed: true, used: 0 });
	// A different conversation has its own history.
	assert.deepEqual(continues.allow('b', 0), { allowed: true, used: 0 });
});

test('a completed turn clears a conversation’s continue history', () => {
	const policy = resolveConfig({ maxResumesPerSession: 1 });
	const continues = new Continues(policy);
	continues.spend('a', 0);
	assert.equal(continues.allow('a', 1).allowed, false);
	continues.reset('a');
	assert.equal(continues.allow('a', 2).allowed, true);
});

test('a window of zero never expires the count', () => {
	const policy = resolveConfig({ maxResumesPerSession: 1, sessionResumeWindowMs: 0 });
	const continues = new Continues(policy);
	continues.spend('a', 0);
	assert.equal(continues.allow('a', 1e12).allowed, false);
});

test('a crash-orphaned turn is found whether or not it was repaired', () => {
	const now = Date.now();
	const cutoff = now - 1000;
	// The log was never read again: the last turn has no ending at all.
	assert.deepEqual(interruptionFromTail([
		{ seq: 4, type: 'turn/start', time: now - 10, data: { turn: 2 } },
		{ seq: 5, type: 'step/start', time: now - 9, data: {} }
	], cutoff), { seq: 4, turn: 2 });
	// Agent-loop resume appended the closer the Harness uses for exactly this.
	assert.deepEqual(interruptionFromTail([
		{ seq: 4, type: 'turn/start', time: now - 10, data: { turn: 2 } },
		{ seq: 5, type: 'turn/end', time: now - 5, data: { turn: 2, reason: { kind: 'interrupted' } } }
	], cutoff), { seq: 5, turn: 2 });
	// Every other ending was somebody's decision, so it is left alone.
	for (const kind of ['completed', 'aborted', 'blocked', 'forked', 'max-tokens']) {
		assert.equal(interruptionFromTail([
			{ seq: 5, type: 'turn/end', time: now, data: { turn: 2, reason: { kind } } }
		], cutoff), undefined, kind);
	}
	// A prompt already recorded after the ending is a continuation in flight:
	// the process stopped before its turn could start, so asking again would
	// append the same message twice.
	assert.equal(interruptionFromTail([
		{ seq: 4, type: 'turn/start', time: now - 10, data: { turn: 2 } },
		{ seq: 5, type: 'turn/end', time: now - 5, data: { turn: 2, reason: { kind: 'interrupted' } } },
		{ seq: 6, type: 'user/message', time: now - 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] } }
	], cutoff), undefined);
	// An interruption outside the window is left to the user.
	assert.equal(interruptionFromTail([
		{ seq: 4, type: 'turn/start', time: now - 5000, data: { turn: 2 } }
	], cutoff), undefined);
	// A window with no turn in it is not an interruption.
	assert.equal(interruptionFromTail([
		{ seq: 3, type: 'step/end', time: now, data: {} }
	], cutoff), undefined);
	assert.equal(interruptionFromTail([], cutoff), undefined);
});

test('the interrupted settings resolve and validate like the others', () => {
	assert.equal(DEFAULTS.resumeInterrupted, true);
	assert.ok(DEFAULTS.interruptedText.length > 0);
	assert.equal(resolveConfig().resumeInterrupted, true);
	assert.equal(resolveConfig({ resumeInterrupted: false }).resumeInterrupted, false);
	assert.throws(() => resolveConfig({ resumeInterrupted: 'no' }), /"resumeInterrupted" must be a boolean/);
	assert.throws(() => resolveConfig({ interruptedText: '   ' }), /"interruptedText" must be a non-empty string/);
});
