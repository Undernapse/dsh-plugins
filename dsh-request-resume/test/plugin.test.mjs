import assert from 'node:assert/strict';
import { test } from 'node:test';

import { apply } from '../index.js';
import { resolveConfig } from '../lib/watch.js';

/** Wait until a predicate holds, so timers settle without fixed sleeps. */
async function until(predicate, label = 'condition', timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise(resolve => { setTimeout(resolve, 5); });
	}
	throw new Error(`timed out waiting for ${label}`);
}

/** One probe outcome: a successful stream, or a terminal failure code. */
function streamOf(outcome) {
	return {
		async *[Symbol.asyncIterator]() {
			if (outcome === 'ok') {
				yield { type: 'finish', reason: { kind: 'stop' } };
				return;
			}
			yield { type: 'finish', reason: { kind: 'error', failure: { code: outcome, message: outcome } } };
		}
	};
}

/**
 * Stand-in for the Client context: the event feed, the model route, the Agent
 * registry, the Session controller, the stored-log reader, effects, and the
 * logger.
 * @param {{probe?: (call: number) => string, prompt?: (request: object) => void, routes?: Record<string, object>, sessions?: object[], tail?: object[], eventCount?: number}} [options]
 *   probe outcomes, controller behaviour, live Agent routes, listed summaries,
 *   the events a stored log ends with, and that log's event count.
 */
function createContext({ probe, prompt, routes = {}, sessions = [], tail = [], eventCount } = {}) {
	const listeners = new Map();
	const logs = [];
	const probes = [];
	const prompts = [];
	const disposers = [];
	const reads = [];
	const opens = [];
	let lists = 0;
	let calls = 0;
	const state = { sessions: [...sessions], tail: [...tail], eventCount };
	const ctx = {
		effect(run) {
			const dispose = run();
			if (typeof dispose === 'function') disposers.push(dispose);
			return dispose;
		},
		on(event, listener) {
			listeners.set(event, listener);
			return () => { listeners.delete(event); };
		},
		inject(deps, callback) {
			// The plugin declares its services, so injection is never used.
			throw new Error(`unexpected injection of ${deps.join(',')}`);
		},
		logger: {
			info: message => { logs.push(message); },
			warn: message => { logs.push(message); }
		},
		llm: {
			stream(options) {
				probes.push(options);
				const outcome = probe === undefined ? 'ok' : probe(calls);
				calls += 1;
				return streamOf(outcome);
			}
		},
		agents: {
			get(id) {
				const route = routes[id];
				if (route === undefined) return undefined;
				return {
					id,
					status: route.status ?? 'idle',
					session: { requestHeader: () => ({ config: { provider: route.provider, model: route.model } }) }
				};
			}
		},
		sessionController: {
			async list() {
				lists += 1;
				return { items: state.sessions };
			},
			async prompt(request) {
				prompts.push(request);
				if (prompt !== undefined) return prompt(request);
				return { accepted: true };
			}
		},
		sessionPersistence: {
			async stat(sessionId) {
				const count = state.eventCount ?? state.tail.length;
				return { header: { id: sessionId, createdAt: 1 }, revision: 'r1', eventCount: state.formatStatus === undefined ? count : count, formatStatus: state.formatStatus };
			},
			async open(sessionId) {
				opens.push(sessionId);
				return {
					async read(offset, length) {
						reads.push({ sessionId, offset, length });
						return { eventState: {}, events: state.tail.slice(-length) };
					},
					async close() {}
				};
			}
		}
	};
	return { ctx, state, listeners, logs, probes, prompts, disposers, reads, opens, lists: () => lists };
}

/** Report one turn ending exactly as the Session feed does. */
function turnEnd(state, { sessionId = 's1', provider = 'apisix', model = 'auto', code, seq = 10 }) {
	const session = { id: sessionId, requestHeader: () => ({ config: { provider, model } }) };
	const reason = code === undefined ? { kind: 'completed' } : { kind: 'error', error: { code, message: code } };
	state.listeners.get('session/event')(session, { type: 'turn/end', seq, data: { turn: 1, reason } });
}

/** A Session summary as the controller lists it. */
function summary(sessionId, overrides = {}) {
	return {
		agentAvailable: false,
		sessionId,
		updatedAt: Date.now(),
		running: false,
		blank: false,
		...overrides
	};
}

/** The stored tail of a Session that ended in an eligible failure. */
function failedTail({ code = 'TIMEOUT', seq = 12, provider = 'apisix', model = 'auto', time = Date.now() } = {}) {
	return [
		{ seq: seq - 9, type: 'request/header', time: time - 5, data: { header: { config: { provider, model } } } },
		{ seq: seq - 1, type: 'assistant/attempt', time: time - 1, data: {} },
		{ seq, type: 'turn/end', time, data: { turn: 1, reason: { kind: 'error', error: { code, message: code } } } }
	];
}

const FAST = {
	initialProbeDelayMs: 0,
	maxProbeDelayMs: 1,
	resumeIntervalMs: 0,
	probeTimeoutMs: 1000,
	sweepOnStart: false,
	rescanIntervalMs: 0
};

test('the plugin declares the services it needs', async () => {
	const module = await import('../index.js');
	assert.equal(module.name, 'request-resume');
	assert.deepEqual(module.inject, ['agents', 'llm', 'sessionController', 'sessionPersistence']);
});

test('one failed turn is watched and continued once its route answers', async () => {
	const state = createContext();
	apply(state.ctx, FAST);
	turnEnd(state, { code: 'SERVER' });
	await until(() => state.prompts.length === 1, 'the continuation');
	assert.equal(state.probes.length, 1);
	assert.deepEqual(state.prompts[0].content, [], 'Continue sends an empty prompt');
	assert.equal(state.prompts[0].mode, 'queue');
	assert.equal(typeof state.prompts[0].requestId, 'string');
	assert.match(state.logs.join('\n'), /answered again; continuing 1 conversation/);
});

test('the probe asks the exact provider and model with one token', async () => {
	const state = createContext();
	apply(state.ctx, FAST);
	turnEnd(state, { provider: 'vllm-local', model: 'deepseek-v4.1-flash-1017', code: 'TIMEOUT' });
	await until(() => state.probes.length === 1, 'the probe');
	assert.equal(state.probes[0].provider, 'vllm-local');
	assert.equal(state.probes[0].model, 'deepseek-v4.1-flash-1017');
	assert.equal(state.probes[0].maxTokens, 1);
	assert.equal(state.probes[0].signal instanceof AbortSignal, true);
});

test('many conversations on one route share a single probe', async () => {
	const state = createContext();
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	state.ctx.llm.stream = (options) => {
		state.probes.push(options);
		return {
			async *[Symbol.asyncIterator]() {
				await gate;
				yield { type: 'finish', reason: { kind: 'stop' } };
			}
		};
	};
	apply(state.ctx, FAST);
	turnEnd(state, { sessionId: 'a', code: 'SERVER' });
	turnEnd(state, { sessionId: 'b', code: 'TIMEOUT' });
	turnEnd(state, { sessionId: 'c', code: 'TRANSPORT' });
	await until(() => state.probes.length === 1, 'the single probe');
	release();
	await until(() => state.prompts.length === 3, 'all three continuations');
	assert.equal(state.probes.length, 1, 'three stuck chats cost one probe');
	assert.deepEqual(state.prompts.map(entry => entry.sessionId).sort(), ['a', 'b', 'c']);
});

test('different routes are probed and continued independently', async () => {
	const state = createContext({ probe: call => (call === 0 ? 'SERVER' : 'ok') });
	apply(state.ctx, FAST);
	turnEnd(state, { sessionId: 'a', provider: 'p1', model: 'm1', code: 'SERVER' });
	turnEnd(state, { sessionId: 'b', provider: 'p2', model: 'm2', code: 'SERVER' });
	await until(() => state.prompts.some(entry => entry.sessionId === 'b'), 'the healthy route continues');
	await until(() => state.prompts.some(entry => entry.sessionId === 'a'), 'the recovered route continues');
	assert.deepEqual(state.prompts.map(entry => entry.sessionId).sort(), ['a', 'b']);
});

test('a probe that keeps failing backs off and tries again', async () => {
	const state = createContext({ probe: call => (call < 2 ? 'TIMEOUT' : 'ok') });
	apply(state.ctx, FAST);
	turnEnd(state, { code: 'SERVER' });
	await until(() => state.prompts.length === 1, 'the continuation after two failed probes');
	assert.equal(state.probes.length, 3);
	assert.match(state.logs.join('\n'), /still unavailable \(TIMEOUT\)/);
});

test('a probe failure that retrying cannot fix stops the watch at once', async () => {
	const state = createContext({ probe: () => 'AUTH' });
	apply(state.ctx, FAST);
	turnEnd(state, { code: 'SERVER' });
	await until(() => state.logs.some(line => line.includes('stopped watching')), 'the give-up');
	assert.equal(state.probes.length, 1);
	assert.deepEqual(state.prompts, []);
});

test('watching stops at the probe limit and leaves the failed turn alone', async () => {
	const state = createContext({ probe: () => 'SERVER' });
	apply(state.ctx, { ...FAST, maxProbes: 2 });
	turnEnd(state, { code: 'SERVER' });
	await until(() => state.logs.some(line => line.includes('stopped watching')), 'the limit');
	assert.equal(state.probes.length, 2);
	assert.match(state.logs.join('\n'), /after 2 probes; 1 conversation\(s\) keep their failed turn/);
});

test('a later completed turn supersedes the failure', async () => {
	const state = createContext();
	apply(state.ctx, { ...FAST, initialProbeDelayMs: 50, maxProbeDelayMs: 50 });
	turnEnd(state, { code: 'SERVER' });
	turnEnd(state, { code: undefined });
	await new Promise(resolve => { setTimeout(resolve, 120); });
	assert.deepEqual(state.prompts, []);
	assert.equal(state.probes.length, 0);
});

test('permanent failures are never watched', async () => {
	for (const code of ['AUTH', 'INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED', 'MALFORMED_RESPONSE']) {
		const state = createContext();
		apply(state.ctx, FAST);
		turnEnd(state, { code });
		await new Promise(resolve => { setTimeout(resolve, 30); });
		assert.equal(state.probes.length, 0, code);
	}
});

test('a controller that refuses the continuation is reported and the rest still run', async () => {
	const state = createContext({
		prompt: (request) => {
			if (request.sessionId === 'a') throw new Error('generation continuation is unavailable');
			return { accepted: true };
		}
	});
	apply(state.ctx, FAST);
	turnEnd(state, { sessionId: 'a', code: 'SERVER' });
	turnEnd(state, { sessionId: 'b', code: 'SERVER' });
	await until(() => state.prompts.length === 2, 'both attempts');
	assert.match(state.logs.join('\n'), /did not continue a: generation continuation is unavailable/);
});

test('a thrown probe is treated as unavailable and can recover', async () => {
	let call = 0;
	const state = createContext();
	state.ctx.llm.stream = () => {
		call += 1;
		if (call === 1) {
			return { async *[Symbol.asyncIterator]() { throw new Error('connection reset'); } };
		}
		return streamOf('ok');
	};
	apply(state.ctx, FAST);
	turnEnd(state, { code: 'TRANSPORT' });
	await until(() => state.prompts.length === 1, 'the continuation');
	assert.equal(call, 2);
});

test('unloading stops the timers and drops a probe in flight', async () => {
	const state = createContext();
	let aborted;
	state.ctx.llm.stream = (options) => {
		state.probes.push(options);
		options.signal.addEventListener('abort', () => { aborted = true; });
		return {
			async *[Symbol.asyncIterator]() {
				await new Promise(resolve => { setTimeout(resolve, 1000); });
				yield { type: 'finish', reason: { kind: 'stop' } };
			}
		};
	};
	apply(state.ctx, { ...FAST, probeTimeoutMs: 5000 });
	turnEnd(state, { code: 'SERVER' });
	await until(() => state.probes.length === 1, 'the probe in flight');
	for (const dispose of state.disposers) dispose();
	await until(() => aborted === true, 'the probe was cancelled');
	assert.deepEqual(state.prompts, []);
});

test('a route that keeps flapping stops continuing one conversation forever', async () => {
	const state = createContext();
	apply(state.ctx, { ...FAST, maxResumesPerSession: 2, sessionResumeWindowMs: 3600000 });
	for (let round = 0; round < 4; round += 1) {
		turnEnd(state, { code: 'SERVER', seq: 100 + round });
		await until(() => state.prompts.length === Math.min(round + 1, 2), `round ${round}`);
		await new Promise(resolve => { setTimeout(resolve, 20); });
	}
	assert.equal(state.prompts.length, 2, 'continued twice, then left to the user');
	assert.match(state.logs.join('\n'), /already continued 2 time\(s\)/);
});

test('a completed turn gives a conversation a fresh continue budget', async () => {
	const state = createContext();
	apply(state.ctx, { ...FAST, maxResumesPerSession: 1 });
	turnEnd(state, { sessionId: 'a', code: 'SERVER', seq: 1 });
	await until(() => state.prompts.length === 1, 'the first continue');
	turnEnd(state, { sessionId: 'a', code: undefined, seq: 2 });
	turnEnd(state, { sessionId: 'a', code: 'TIMEOUT', seq: 3 });
	await until(() => state.prompts.length === 2, 'the second continue');
});

test('the startup scan reads only a bounded tail and continues the failure', async () => {
	const state = createContext({
		sessions: [summary('old', { updatedAt: Date.now() })],
		tail: failedTail(),
		eventCount: 900
	});
	apply(state.ctx, { ...FAST, sweepOnStart: true, sweepLookbackEvents: 300 });
	await until(() => state.prompts.length === 1, 'the swept continuation');
	assert.equal(state.prompts[0].sessionId, 'old');
	// Only the tail was read, and only as far back as the lookback allows.
	assert.equal(state.reads.length, 1);
	assert.equal(state.reads[0].length, 300);
	assert.equal(state.reads[0].offset, 600);
	assert.ok(state.reads[0].length < 900, 'the whole log was never read');
});

test('the scan skips subagent children, running turns, and blank Sessions', async () => {
	for (const overrides of [{ origin: 'subagent' }, { running: true }, { blank: true }]) {
		const state = createContext({
			sessions: [summary('s', { updatedAt: Date.now(), ...overrides })],
			tail: failedTail(),
			eventCount: 12
		});
		apply(state.ctx, { ...FAST, sweepOnStart: true });
		await new Promise(resolve => { setTimeout(resolve, 40); });
		assert.equal(state.reads.length, 0, JSON.stringify(overrides));
		assert.deepEqual(state.prompts, [], JSON.stringify(overrides));
	}
});

test('the scan ignores a last turn that did not fail', async () => {
	for (const tail of [
		[{ seq: 12, type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } }],
		[{ seq: 12, type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH' } } } }],
		[{ seq: 1, type: 'step/start', time: Date.now(), data: {} }]
	]) {
		const state = createContext({ sessions: [summary('s', { updatedAt: Date.now() })], tail, eventCount: tail.length });
		apply(state.ctx, { ...FAST, sweepOnStart: true });
		await new Promise(resolve => { setTimeout(resolve, 40); });
		assert.deepEqual(state.prompts, [], JSON.stringify(tail.at(-1)));
	}
});

test('a cold Session takes its route from the tail when it has no live Agent', async () => {
	const state = createContext({
		sessions: [summary('cold', { updatedAt: Date.now() })],
		tail: failedTail({ provider: 'vllm-local', model: 'm' }),
		eventCount: 12
	});
	apply(state.ctx, { ...FAST, sweepOnStart: true });
	await until(() => state.probes.length === 1, 'the probe for the cold route');
	assert.equal(state.probes[0].provider, 'vllm-local');
	assert.equal(state.probes[0].model, 'm');
});

test('a live Session takes its route from the Agent, not from the log', async () => {
	const tail = [{ seq: 12, type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'error', error: { code: 'TIMEOUT' } } } }];
	const state = createContext({
		sessions: [summary('live', { updatedAt: Date.now(), agentAvailable: true })],
		routes: { live: { provider: 'apisix', model: 'auto' } },
		tail,
		eventCount: 12
	});
	apply(state.ctx, { ...FAST, sweepOnStart: true });
	await until(() => state.probes.length === 1, 'the probe for the live route');
	assert.equal(state.probes[0].provider, 'apisix');
});

test('the periodic scan picks up a failure that appears after startup', async () => {
	const state = createContext({ routes: { late: { provider: 'apisix', model: 'auto' } }, tail: failedTail(), eventCount: 12 });
	apply(state.ctx, { ...FAST, sweepOnStart: false, rescanIntervalMs: 10 });
	await new Promise(resolve => { setTimeout(resolve, 30); });
	assert.deepEqual(state.prompts, [], 'nothing to find yet');
	// A chat fails while the plugin is already running: its Agent is live.
	state.state.sessions.push(summary('late', { updatedAt: Date.now(), agentAvailable: true }));
	await until(() => state.prompts.length === 1, 'the periodic continuation');
	assert.equal(state.prompts[0].sessionId, 'late');
});

test('the periodic scan only looks at recently active conversations', async () => {
	const state = createContext({
		sessions: [
			summary('stale', { updatedAt: Date.now() - 3600000, agentAvailable: true }),
			summary('fresh', { updatedAt: Date.now(), agentAvailable: true })
		],
		routes: { stale: { provider: 'p', model: 'm' }, fresh: { provider: 'p', model: 'm' } },
		tail: failedTail(),
		eventCount: 12
	});
	apply(state.ctx, { ...FAST, sweepOnStart: false, rescanIntervalMs: 10, recentActiveMs: 900000 });
	await until(() => state.prompts.length >= 1, 'the recent continuation');
	await new Promise(resolve => { setTimeout(resolve, 40); });
	assert.deepEqual(state.prompts.map(entry => entry.sessionId), ['fresh']);
	assert.ok(state.reads.every(read => read.sessionId !== 'stale'), 'the stale log was never read');
});

test('a conversation that did not move is read once, not on every pass', async () => {
	const state = createContext({
		sessions: [summary('same', { updatedAt: Date.now() })],
		tail: failedTail(),
		eventCount: 12
	});
	apply(state.ctx, { ...FAST, sweepOnStart: true, rescanIntervalMs: 10 });
	await until(() => state.prompts.length === 1, 'the continuation');
	await new Promise(resolve => { setTimeout(resolve, 60); });
	assert.equal(state.reads.length, 1, 'the unchanged log was not read again');
	assert.ok(state.lists() >= 2, 'the periodic passes still ran');
});

test('one failure is attempted once, even when passes keep seeing it', async () => {
	const state = createContext({
		prompt: () => { throw new Error('generation continuation is unavailable'); },
		sessions: [summary('stuck', { updatedAt: Date.now() })],
		tail: failedTail(),
		eventCount: 12
	});
	apply(state.ctx, { ...FAST, sweepOnStart: true, rescanIntervalMs: 10 });
	await until(() => state.prompts.length === 1, 'the first attempt');
	// The Session moves (the refusal wrote an inbox event) but fails the same way.
	state.state.sessions[0] = summary('stuck', { updatedAt: Date.now() + 1000 });
	await new Promise(resolve => { setTimeout(resolve, 60); });
	assert.equal(state.prompts.length, 1, 'the same failure was not retried');
});

test('a scan that cannot read one log still continues the rest', async () => {
	const state = createContext({
		sessions: [summary('broken', { updatedAt: Date.now() }), summary('good', { updatedAt: Date.now() })],
		tail: failedTail(),
		eventCount: 12
	});
	const stat = state.ctx.sessionPersistence.stat;
	state.ctx.sessionPersistence.stat = async (sessionId, options) => {
		if (sessionId === 'broken') throw new Error('unreadable log');
		return stat(sessionId, options);
	};
	apply(state.ctx, { ...FAST, sweepOnStart: true });
	await until(() => state.prompts.length === 1, 'the readable continuation');
	assert.equal(state.prompts[0].sessionId, 'good');
	assert.match(state.logs.join('\n'), /could not inspect broken: unreadable log/);
});

test('a bad setting fails activation', () => {
	const state = createContext();
	assert.throws(() => apply(state.ctx, { maxProbes: -1 }), /"maxProbes"/);
	assert.throws(() => apply(state.ctx, { tailEvents: 0 }), /"tailEvents" must be a positive integer/);
});

/** The stored tail of a turn a restart interrupted. */
function interruptedTail({ repaired = true, turn = 2, time = Date.now() } = {}) {
	const events = [
		{ seq: 3, type: 'turn/end', time: time - 20, data: { turn: 1, reason: { kind: 'completed' } } },
		{ seq: 4, type: 'turn/start', time: time - 10, data: { turn } },
		{ seq: 5, type: 'step/start', time: time - 9, data: { turn, step: 1 } }
	];
	if (repaired) {
		events.push({ seq: 6, type: 'turn/end', time, data: { turn, reason: { kind: 'interrupted' } } });
	}
	return events;
}

test('the startup scan continues a turn a restart orphaned', async () => {
	for (const repaired of [false, true]) {
		const state = createContext({
			sessions: [summary('crashed', { updatedAt: Date.now() })],
			tail: interruptedTail({ repaired }),
			eventCount: 6
		});
		apply(state.ctx, { ...FAST, sweepOnStart: true });
		await until(() => state.prompts.length === 1, `the interrupted continuation (repaired=${repaired})`);
		assert.equal(state.prompts[0].sessionId, 'crashed');
		assert.equal(state.prompts[0].content.length, 1);
		assert.equal(state.prompts[0].content[0].type, 'text');
		assert.equal(state.prompts[0].content[0].text, resolveConfig().interruptedText);
		assert.deepEqual(state.probes, [], 'an interrupted turn needs no route probe');
	}
});

test('an interrupted turn is not continued when that is turned off', async () => {
	const state = createContext({
		sessions: [summary('crashed', { updatedAt: Date.now() })],
		tail: interruptedTail(),
		eventCount: 6
	});
	apply(state.ctx, { ...FAST, sweepOnStart: true, resumeInterrupted: false });
	await new Promise(resolve => { setTimeout(resolve, 40); });
	assert.deepEqual(state.prompts, []);
});

test('an aborted turn is the user’s decision and is not continued', async () => {
	const state = createContext({
		sessions: [summary('stopped', { updatedAt: Date.now() })],
		tail: [
			{ seq: 4, type: 'turn/start', time: Date.now() - 10, data: { turn: 2 } },
			{ seq: 6, type: 'turn/end', time: Date.now(), data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } }
		],
		eventCount: 6
	});
	apply(state.ctx, { ...FAST, sweepOnStart: true });
	await new Promise(resolve => { setTimeout(resolve, 40); });
	assert.deepEqual(state.prompts, []);
});

test('one orphaned turn is continued once, not on every pass', async () => {
	const state = createContext({
		sessions: [summary('crashed', { updatedAt: Date.now() })],
		tail: interruptedTail(),
		eventCount: 6
	});
	apply(state.ctx, { ...FAST, sweepOnStart: true, rescanIntervalMs: 20 });
	await until(() => state.prompts.length === 1, 'the first continuation');
	await new Promise(resolve => { setTimeout(resolve, 80); });
	assert.equal(state.prompts.length, 1);
});

test('a long turn whose start is outside the first window is still found', async () => {
	const tail = [];
	for (let seq = 1; seq <= 900; seq += 1) {
		tail.push({ seq, type: 'step/start', time: Date.now() - 10, data: {} });
	}
	tail[100] = { seq: 101, type: 'turn/start', time: Date.now() - 20, data: { turn: 1 } };
	const state = createContext({ sessions: [summary('long', { updatedAt: Date.now() })], tail, eventCount: 900 });
	apply(state.ctx, { ...FAST, sweepOnStart: true, sweepLookbackEvents: 300 });
	await until(() => state.prompts.length === 1, 'the deep-read continuation');
	assert.equal(state.reads.length, 2, 'the window was widened once');
	assert.equal(state.prompts[0].sessionId, 'long');
});

test('a turn that became live during the sweep is not interrupted', async () => {
	const state = createContext({
		sessions: [summary('live', { updatedAt: Date.now() })],
		routes: { live: { provider: 'apisix', model: 'auto', status: 'running' } },
		tail: interruptedTail({ repaired: false }),
		eventCount: 6
	});
	apply(state.ctx, { ...FAST, sweepOnStart: true });
	await new Promise(resolve => { setTimeout(resolve, 40); });
	assert.deepEqual(state.prompts, []);
});
