import assert from 'node:assert/strict';
import { test } from 'node:test';

import { apply, imageOffloadProjection } from '../index.js';

/** One retained image block. */
const image = (id) => ({ type: 'image', attachment: { attachmentId: `sha256:${id}` } });
/** N retained images. */
const images = (prefix, count) => Array.from({ length: count }, (_, index) => image(`${prefix}${index}`));

/**
 * Minimal session double: a log, the messages the projection derived so far,
 * and the `image/offload` fold the real SurfaceManager performs.
 */
class FakeSession {
	events = [];
	projected = new Map();
	id = 'session-1';

	get surface() {
		return this;
	}

	get nodes() {
		return this.events
			.filter((event) => event.type === 'user/message' || event.type === 'tool/result')
			.map((event) => event.seq);
	}

	eventAt(seq) {
		return this.events[seq];
	}

	requestHeader() {
		return { config: { provider: 'fake', model: 'fake-model' } };
	}

	deriveEventMessage(event) {
		const projected = this.projected.get(event.seq);
		if (projected !== undefined) return projected;
		if (event.type === 'user/message') return event.data;
		if (event.type === 'tool/result') return event.data.message;
		return null;
	}

	pushUser(content) {
		const seq = this.events.length;
		this.events.push({ type: 'user/message', seq, data: { content } });
		return seq;
	}

	pushTool(callId, content) {
		const seq = this.events.length;
		this.events.push({ type: 'tool/result', seq, data: { callId, message: { content } } });
		return seq;
	}

	append(type, data) {
		const seq = this.events.length;
		const event = { type, seq, data };
		this.events.push(event);
		if (type === 'image/offload') {
			const messages = imageOffloadProjection.project(event, {
				nodes: this.nodes,
				events: this.events,
				baseSeq: 0,
				messages: this.projected
			});
			for (const [targetSeq, message] of messages) this.projected.set(targetSeq, message);
		}
		return event;
	}

	offloads() {
		return this.events.filter((event) => event.type === 'image/offload');
	}

	retained() {
		let count = 0;
		for (const seq of this.nodes) {
			const message = this.deriveEventMessage(this.eventAt(seq));
			for (const block of message.content) if (block.type === 'image' && block.offloaded !== true) count += 1;
		}
		return count;
	}
}

/** Mount the plugin on a recording context. */
function mount(config, { builtInProjection = false, loaderEntries = [] } = {}) {
	const handlers = new Map();
	const logs = [];
	// A plain array stands for `entries()`; an object stands for the Loader itself.
	const loader = Array.isArray(loaderEntries) ? { entries: () => loaderEntries } : loaderEntries;
	const projections = builtInProjection
		? [{ type: 'image/offload', project: () => { throw new Error('the built-in projection must win'); } }]
		: [];
	const ctx = {
		logger: {
			info: (message) => logs.push(message),
			warn: (message) => logs.push(`warn:${message}`)
		},
		sessions: {
			messageProjections: projections,
			registerMessageProjection(projection) {
				if (projections.some((item) => item.type === projection.type)) throw new Error('duplicate projection');
				projections.push(projection);
				return () => {};
			}
		},
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
		},
		get: (name) => (name === 'loader' ? loader : undefined)
	};
	apply(ctx, config);
	const dispatch = async (event, payload, fallback) => {
		const list = handlers.get(event) ?? [];
		const run = async (index) => (index >= list.length ? fallback : list[index](payload, () => run(index + 1)));
		return run(0);
	};
	return { ctx, logs, projections, dispatch };
}

/** One turn signal, distinct per call, as the agent loop hands out per turn. */
const turnSignal = () => ({ aborted: false });

/** Run one pre-step and return its decision. */
const preStep = (harness, session, { pending = [], provider = 'fake', signal = turnSignal() } = {}) => harness.dispatch(
	'agent/pre-step',
	{ agent: { session }, messages: pending, signal, modelSelection: { provider, model: 'fake-model' } },
	{ kind: 'enter', messages: pending }
);

/** Run one failed request and return the waterfall outcome. */
const requestError = (harness, session, failure, { provider = 'fake', signal = turnSignal() } = {}) => harness.dispatch(
	'agent/request-error',
	{ agent: { session }, provider, failure, signal },
	'delegated'
);

/** The failure the gateway actually returned for this session. */
const GATEWAY_400 = {
	code: 'INVALID_REQUEST',
	status: 400,
	message: '400: {"message":"At most 25 image(s) may be provided in one prompt. (parameter=image)","type":"BadRequestError","param":"image","code":400}'
};

test('a surface that fits the budget is left alone', async () => {
	const harness = mount({ maxImages: 25 });
	const session = new FakeSession();
	session.pushUser(images('a', 20));
	const decision = await preStep(harness, session);
	assert.equal(decision.kind, 'enter');
	assert.equal(session.offloads().length, 0);
	assert.equal(session.retained(), 20);
});

test('the oldest images are offloaded down to the budget', async () => {
	const harness = mount({ maxImages: 10, reserve: 0 });
	const session = new FakeSession();
	const first = session.pushUser(images('a', 8));
	session.pushTool('call-1', images('b', 8));
	session.pushUser(images('c', 10));
	await preStep(harness, session);
	assert.equal(session.retained(), 10);
	const [offload] = session.offloads();
	// 26 images, 10 fit: the sixteen oldest go, oldest first.
	assert.deepEqual(offload.data.targets, [
		{ seq: first, imageIndexes: [0, 1, 2, 3, 4, 5, 6, 7] },
		{ seq: first + 1, imageIndexes: [0, 1, 2, 3, 4, 5, 6, 7] }
	]);
	// The durable event is untouched; only the projection marks the images.
	assert.equal(session.events[first].data.content[0].offloaded, undefined);
	assert.equal(session.deriveEventMessage(session.eventAt(first)).content[0].offloaded, true);
});

test('room is made for the images the step itself appends', async () => {
	const harness = mount({ maxImages: 20, reserve: 0 });
	const session = new FakeSession();
	session.pushUser(images('a', 18));
	const pending = [{ content: images('p', 5) }];
	await preStep(harness, session, { pending });
	assert.equal(session.retained(), 15);
	assert.equal(session.offloads().length, 1);
});

test('a second pass over the same surface records nothing new', async () => {
	const harness = mount({ maxImages: 10, reserve: 0 });
	const session = new FakeSession();
	session.pushUser(images('a', 16));
	await preStep(harness, session);
	assert.equal(session.retained(), 10);
	await preStep(harness, session);
	assert.equal(session.retained(), 10);
	assert.equal(session.offloads().length, 1);
});

test('the reported failure is repaired instead of failing the turn', async () => {
	const harness = mount({ reserve: 1 });
	const session = new FakeSession();
	session.pushUser(images('a', 30));
	// Nothing is known about this route before it speaks, so the first request
	// is sent and refused, exactly as in the failed turn.
	await preStep(harness, session);
	assert.equal(session.offloads().length, 0, 'no guess without a known limit');
	const outcome = await requestError(harness, session, GATEWAY_400);
	assert.deepEqual(outcome, { kind: 'retry' });
	assert.equal(session.retained(), 24);
	assert.equal(session.offloads().length, 1);
	assert.match(harness.logs.at(-1), /at most 25 image\(s\).*offloaded 6/);
});

test('the learned limit keeps every later request inside the budget', async () => {
	const harness = mount({ reserve: 1 });
	const session = new FakeSession();
	session.pushUser(images('a', 30));
	await requestError(harness, session, GATEWAY_400);
	assert.equal(session.retained(), 24);
	session.pushUser(images('extra', 4));
	await preStep(harness, session);
	assert.equal(session.retained(), 24, 'the next pictures are offloaded before the request');
	assert.equal(session.offloads().length, 2);
});

test('a turn that cannot be repaired stops retrying and reports the failure', async () => {
	const harness = mount({ maxRecoveries: 2 });
	const session = new FakeSession();
	session.pushUser(images('a', 30));
	// The same turn signal covers every retry of one request.
	const signal = turnSignal();
	assert.deepEqual(await requestError(harness, session, GATEWAY_400, { signal }), { kind: 'retry' });
	// A route whose real limit is lower than the one it stated keeps refusing.
	session.pushUser(images('b', 30));
	assert.deepEqual(await requestError(harness, session, { ...GATEWAY_400, message: 'At most 10 image(s) may be provided' }, { signal }), { kind: 'retry' });
	assert.equal(await requestError(harness, session, GATEWAY_400, { signal }), 'delegated');
	assert.match(harness.logs.at(-1), /after 2 recoveries; reporting the failure/);
});

test('a new turn gets a fresh budget', async () => {
	const harness = mount({ maxRecoveries: 1 });
	const session = new FakeSession();
	session.pushUser(images('a', 30));
	assert.deepEqual(await requestError(harness, session, GATEWAY_400, { signal: turnSignal() }), { kind: 'retry' });
	session.pushUser(images('b', 10));
	assert.deepEqual(await requestError(harness, session, GATEWAY_400, { signal: turnSignal() }), { kind: 'retry' });
});

test('unrelated failures fall through untouched', async () => {
	const harness = mount({ maxImages: 10 });
	const session = new FakeSession();
	session.pushUser(images('a', 30));
	const outcome = await requestError(harness, session, {
		code: 'QUOTA',
		message: 'You have used at most 25 image(s) worth of your quota'
	});
	assert.equal(outcome, 'delegated');
	assert.equal(session.offloads().length, 0);
});

test('an aborted request is never repaired', async () => {
	const harness = mount({});
	const session = new FakeSession();
	session.pushUser(images('a', 30));
	const outcome = await requestError(harness, session, GATEWAY_400, { signal: { aborted: true } });
	assert.equal(outcome, 'delegated');
	assert.equal(session.offloads().length, 0);
});

test('recovery can be turned off while keeping the proactive trim', async () => {
	const harness = mount({ maxImages: 10, recover: false });
	const session = new FakeSession();
	session.pushUser(images('a', 30));
	assert.equal(await requestError(harness, session, GATEWAY_400), 'delegated');
	assert.equal(session.offloads().length, 0);
});

test("DSH's own image budget failure is offloaded by exactly what the adapter asks", async () => {
	const harness = mount({});
	const session = new FakeSession();
	session.pushUser(images('a', 8));
	const outcome = await requestError(harness, session, {
		code: 'IMAGE_OFFLOAD_REQUIRED',
		message: 'pi-ai request images exceed the route image budget; 3 more oldest occurrence(s) must be offloaded.',
		offloadImages: 3
	});
	assert.deepEqual(outcome, { kind: 'retry' });
	assert.equal(session.retained(), 5);
	// The adapter's request implies the route takes 5, so the next request is
	// trimmed proactively instead of being refused again.
	session.pushUser(images('extra', 6));
	await preStep(harness, session);
	assert.equal(session.retained(), 3);
});

test('a compaction summary refused for its images is repaired the same way', async () => {
	const harness = mount({ reserve: 1 });
	const session = new FakeSession();
	session.pushUser(images('a', 30));
	const outcome = await harness.dispatch(
		'compaction/summary-error',
		{ session, sourceEventSeqs: session.nodes, error: { failure: GATEWAY_400 } },
		false
	);
	assert.equal(outcome, true);
	assert.equal(session.retained(), 24);
});

test('a profile that already owns the projection keeps its definition', () => {
	const harness = mount({}, { builtInProjection: true });
	assert.equal(harness.projections.length, 1);
	assert.equal(harness.projections[0].project.name, 'project');
});

test('a profile without the built-in plugin gets the fallback projection', () => {
	const harness = mount({});
	assert.equal(harness.projections.length, 1);
	assert.equal(harness.projections[0].type, 'image/offload');
});

/** A pi-ai row declaring an image limit for the fake route. */
const piAiRow = (maxRequestImages) => [{
	options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { fake: { maxRequestImages } } } }
}];

/** A deepseek row declaring the equivalent limit. */
const deepseekRow = (maxImagesPerRequest) => [{
	options: { name: '@deepseek-ai/dsh-llm-deepseek', config: { maxImagesPerRequest } }
}];

test('the adapter declaration replaces any fallback', async () => {
	const harness = mount({ maxImages: 20, reserve: 0 }, { loaderEntries: piAiRow(6) });
	const session = new FakeSession();
	session.pushUser(images('a', 9));
	await preStep(harness, session);
	assert.equal(session.retained(), 6);
});

test("the declaration is read from the Loader's real entry store", async () => {
	const harness = mount({ reserve: 0 }, {
		loaderEntries: {
			store: { 'llm-pi-ai': piAiRow(6)[0] }
		}
	});
	const session = new FakeSession();
	session.pushUser(images('a', 9));
	await preStep(harness, session);
	assert.equal(session.retained(), 6);
});

test('the deepseek adapter declaration is read too', async () => {
	const harness = mount({ reserve: 0 }, { loaderEntries: deepseekRow(5) });
	const session = new FakeSession();
	session.pushUser(images('a', 9));
	await preStep(harness, session);
	assert.equal(session.retained(), 5);
});

test('an explicit per-route limit wins when it is the tightest', async () => {
	const harness = mount({ providerLimits: { fake: 4 }, reserve: 0 }, { loaderEntries: piAiRow(9) });
	const session = new FakeSession();
	session.pushUser(images('a', 9));
	await preStep(harness, session);
	assert.equal(session.retained(), 4);
});

test('an unusable loader never breaks the trim', async () => {
	const harness = mount({ maxImages: 4, reserve: 0 });
	harness.ctx.get = () => ({ entries: () => { throw new Error('loader is closed'); } });
	const session = new FakeSession();
	session.pushUser(images('a', 9));
	await preStep(harness, session);
	assert.equal(session.retained(), 4);
	assert.ok(harness.logs.some((log) => log.startsWith('warn:image-offload: cannot read the fake image limit')));
});

test('a host without a loader still applies the fallback', async () => {
	const harness = mount({ maxImages: 4, reserve: 0 });
	harness.ctx.get = () => undefined;
	const session = new FakeSession();
	session.pushUser(images('a', 9));
	await preStep(harness, session);
	assert.equal(session.retained(), 4);
});

test('a trim that throws never fails the step', async () => {
	const harness = mount({ maxImages: 4 });
	const session = new FakeSession();
	session.pushUser(images('a', 9));
	session.append = () => { throw new Error('log is closed'); };
	const decision = await preStep(harness, session);
	assert.equal(decision.kind, 'enter');
	assert.match(harness.logs.at(-1), /warn:image-offload: proactive trim failed: log is closed/);
});

test('no limit, no fallback, and no refusal leaves the request untouched', async () => {
	const harness = mount({});
	const session = new FakeSession();
	session.pushUser(images('a', 30));
	await preStep(harness, session);
	assert.equal(session.retained(), 30);
	assert.equal(session.offloads().length, 0);
});
