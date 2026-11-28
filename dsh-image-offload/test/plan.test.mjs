import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
	DEFAULTS,
	countRetained,
	countRetainedAll,
	limitFromFailure,
	planRecovery,
	planTrim,
	resolveConfig,
	routeLimit,
	selectOldest
} from '../lib/plan.js';

const image = () => ({ type: 'image', attachment: { attachmentId: 'a' } });
const offloadedImage = () => ({ type: 'image', attachment: { attachmentId: 'b' }, offloaded: true });
const text = (value) => ({ type: 'text', text: value });

test('configuration rejects unknown keys instead of silently ignoring them', () => {
	assert.throws(() => resolveConfig({ maxImage: 3 }), /unknown config key "maxImage"/);
});

test('configuration validates every value', () => {
	assert.throws(() => resolveConfig({ maxImages: 0 }), /maxImages \(0\) must be a positive safe integer/);
	assert.throws(() => resolveConfig({ maxImages: 1.5 }), /maxImages \(1\.5\)/);
	assert.throws(() => resolveConfig({ reserve: -1 }), /reserve \(-1\)/);
	assert.throws(() => resolveConfig({ maxRecoveries: 0 }), /maxRecoveries \(0\)/);
	assert.throws(() => resolveConfig({ proactive: 'yes' }), /proactive \(yes\) must be a boolean/);
	assert.throws(() => resolveConfig({ providerLimits: { '': 3 } }), /non-empty route names/);
	assert.throws(() => resolveConfig({ providerLimits: { vllm: -2 } }), /providerLimits\.vllm \(-2\)/);
	assert.throws(() => resolveConfig([]), /config must be an object/);
});

test('configuration applies the documented defaults and freezes them', () => {
	const config = resolveConfig();
	assert.deepEqual(config, DEFAULTS);
	assert.ok(Object.isFrozen(config));
	assert.equal('maxImages' in config, false, 'no fallback unless the row sets one');
	const raw = { providerLimits: { vllm: 25 } };
	const resolved = resolveConfig(raw);
	assert.equal(resolved.providerLimits.vllm, 25);
	assert.notEqual(resolved.providerLimits, raw.providerLimits, 'the policy is detached from the row');
	assert.ok(Object.isFrozen(resolved.providerLimits));
});

test('the smallest known limit wins, and the fallback never overrules a fact', () => {
	assert.equal(routeLimit({ explicit: 40, declared: 25, learned: 20, fallback: 3 }), 20);
	assert.equal(routeLimit({ declared: 25, fallback: 3 }), 25);
	assert.equal(routeLimit({ learned: 10 }), 10);
	assert.equal(routeLimit({ fallback: 25 }), 25);
	assert.equal(routeLimit({}), undefined);
	assert.equal(routeLimit({ explicit: undefined, declared: 0 }), 0, 'a route can state it takes none');
});

test('only unmarked images count as retained', () => {
	assert.equal(countRetained([image(), offloadedImage(), text('x')]), 1);
	assert.equal(countRetained(undefined), 0);
	assert.equal(countRetainedAll([[image()], [image(), image()]]), 3);
});

test('selection indexes every occurrence, including already offloaded ones', () => {
	const entries = [
		{ seq: 1, content: [offloadedImage(), image(), text('x'), image()] },
		{ seq: 2, content: [offloadedImage()] },
		{ seq: 3, content: [image()] }
	];
	// Message 1 holds images 0 (offloaded), 1 and 2; the text block takes no index.
	assert.deepEqual(selectOldest(entries, 3), [
		{ seq: 1, imageIndexes: [1, 2] },
		{ seq: 3, imageIndexes: [0] }
	]);
	assert.deepEqual(selectOldest(entries, 0), []);
	assert.deepEqual(selectOldest(entries, 9), [
		{ seq: 1, imageIndexes: [1, 2] },
		{ seq: 3, imageIndexes: [0] }
	], 'asking for more than remains selects only what remains');
});

test('a trim keeps a reserve for the next picture', () => {
	const entries = [{ seq: 1, content: Array.from({ length: 10 }, image) }];
	const plan = planTrim({ entries, pending: 0, limit: 25, reserve: 2 });
	assert.equal(plan.offload, 0, 'ten images leave plenty of room under 25');
	const tight = planTrim({ entries, pending: 0, limit: 8, reserve: 2 });
	assert.equal(tight.offload, 4);
	assert.deepEqual(tight.targets, [{ seq: 1, imageIndexes: [0, 1, 2, 3] }]);
});

test('a trim makes room for the images the step is about to append', () => {
	const entries = [{ seq: 1, content: Array.from({ length: 6 }, image) }];
	const plan = planTrim({ entries, pending: 3, limit: 5, reserve: 0 });
	assert.equal(plan.offload, 4);
});

test('a trim never empties the budget below one image', () => {
	const entries = [{ seq: 1, content: [image(), image()] }];
	const plan = planTrim({ entries, pending: 0, limit: 1, reserve: 5 });
	assert.equal(plan.offload, 1);
});

test('recovery trims down to the stated count, not below it', () => {
	const entries = [{ seq: 1, content: Array.from({ length: 30 }, image) }];
	const plan = planRecovery({ entries, limit: 25, reserve: 1 });
	assert.equal(plan.offload, 6);
	assert.equal(plan.retained - plan.offload, 24);
	assert.equal(planRecovery({ entries, limit: 40, reserve: 1 }).offload, 0);
});

test('the gateway error from the reported failure is understood', () => {
	// Verbatim from a pi-ai route behind an OpenAI-compatible gateway.
	assert.equal(
		limitFromFailure({
			code: 'INVALID_REQUEST',
			message: '400: {"message":"At most 25 image(s) may be provided in one prompt. (parameter=image)","type":"BadRequestError","param":"image","code":400}'
		}),
		25
	);
});

test('other provider phrasings and shapes are understood', () => {
	assert.equal(limitFromFailure({ message: 'Maximum of 10 images per request' }), 10);
	assert.equal(limitFromFailure({ message: '50 images are the maximum' }), 50);
	assert.equal(limitFromFailure({ message: 'Images per prompt must be 8 or fewer' }), 8);
	assert.equal(limitFromFailure({ message: 'At most 1 image(s) may be provided' }), 1);
});

test('failures that are not about images are never mistaken for a limit', () => {
	assert.equal(limitFromFailure({ code: 'RATE_LIMIT', message: 'at most 25 images per minute' }), undefined);
	assert.equal(limitFromFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'over at most 25 image(s)' }), undefined);
	assert.equal(limitFromFailure({ code: 'SERVER', message: 'upstream exploded' }), undefined);
	assert.equal(limitFromFailure({ message: '' }), undefined);
	assert.equal(limitFromFailure(null), undefined);
	assert.equal(limitFromFailure('At most 5 images'), undefined);
});
