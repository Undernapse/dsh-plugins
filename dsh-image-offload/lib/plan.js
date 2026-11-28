/**
 * Planning and parsing shared by the image-offload plugin and its tests.
 *
 * The plugin never rewrites message content. It selects image occurrences of
 * the current model-visible surface and records one durable `image/offload`
 * decision; DSH's own projection then renders those occurrences as bookmark
 * text on every later request. These helpers only count, select, and read
 * what a provider said, so they stay pure and testable.
 *
 * @module dsh-image-offload/plan
 */

/** Default policy. `maxImages` is unset deliberately: the provider is the source of truth. */
export const DEFAULTS = Object.freeze({
	/** Explicit per-route limits, for providers that state none of their own. */
	providerLimits: Object.freeze({}),
	/** Spare images kept below a known limit, so one new picture never trips it. */
	reserve: 2,
	/** Trim the surface before each request instead of waiting for a failure. */
	proactive: true,
	/** Offload and retry when the provider rejects a request for its images. */
	recover: true,
	/** How often one request may be repaired before the failure is reported. */
	maxRecoveries: 3
});

/** Configuration keys this plugin accepts. */
const CONFIG_KEYS = Object.freeze([
	'providerLimits',
	'maxImages',
	'reserve',
	'proactive',
	'recover',
	'maxRecoveries'
]);

/** The smallest image count a proactive trim may plan for. */
const MIN_BUDGET = 1;

/**
 * Resolve and validate the plugin configuration.
 * @param raw - the row's `config` object, omitted for every default.
 * @returns a detached, deeply immutable policy.
 * @throws when a key or value is unusable, naming the offending entry.
 */
export function resolveConfig(raw = {}) {
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error('image-offload: config must be an object');
	}
	for (const key of Object.keys(raw)) {
		if (!CONFIG_KEYS.includes(key)) {
			throw new Error(`image-offload: unknown config key "${key}" (allowed: ${CONFIG_KEYS.join(', ')})`);
		}
	}
	const providerLimits = Object.freeze({ ...(raw.providerLimits ?? DEFAULTS.providerLimits) });
	for (const [provider, limit] of Object.entries(providerLimits)) {
		if (provider.length === 0) throw new Error('image-offload: providerLimits keys must be non-empty route names');
		if (!Number.isSafeInteger(limit) || limit < 0) {
			throw new Error(`image-offload: providerLimits.${provider} (${String(limit)}) must be a non-negative safe integer`);
		}
	}
	const maxImages = raw.maxImages;
	if (maxImages !== undefined && (!Number.isSafeInteger(maxImages) || maxImages < MIN_BUDGET)) {
		throw new Error(`image-offload: maxImages (${String(maxImages)}) must be a positive safe integer`);
	}
	const reserve = raw.reserve ?? DEFAULTS.reserve;
	if (!Number.isSafeInteger(reserve) || reserve < 0) {
		throw new Error(`image-offload: reserve (${String(reserve)}) must be a non-negative safe integer`);
	}
	const maxRecoveries = raw.maxRecoveries ?? DEFAULTS.maxRecoveries;
	if (!Number.isSafeInteger(maxRecoveries) || maxRecoveries < 1) {
		throw new Error(`image-offload: maxRecoveries (${String(maxRecoveries)}) must be a positive safe integer`);
	}
	const proactive = raw.proactive ?? DEFAULTS.proactive;
	const recover = raw.recover ?? DEFAULTS.recover;
	for (const [key, value] of [['proactive', proactive], ['recover', recover]]) {
		if (typeof value !== 'boolean') throw new Error(`image-offload: ${key} (${String(value)}) must be a boolean`);
	}
	return Object.freeze({
		providerLimits,
		reserve,
		proactive,
		recover,
		maxRecoveries,
		...(maxImages === undefined ? {} : { maxImages })
	});
}

/**
 * Decide the image count one route accepts, provider truth first.
 *
 * Every known count — explicit override, adapter declaration, or a limit the
 * provider itself stated — is a true refusal point, so the smallest wins.
 * The `maxImages` fallback applies only when none is known, because a guess
 * must never overrule a fact.
 *
 * @param options.explicit - configured per-route override.
 * @param options.declared - limit read from the mounted adapter's configuration.
 * @param options.learned - limit the provider stated in an earlier rejection.
 * @param options.fallback - `maxImages`, used only when nothing else is known.
 * @returns the images a request may carry, or undefined when nothing is known.
 */
export function routeLimit({ explicit, declared, learned, fallback }) {
	const known = [explicit, declared, learned].filter((value) => Number.isSafeInteger(value) && value >= 0);
	if (known.length > 0) return Math.min(...known);
	return Number.isSafeInteger(fallback) && fallback >= MIN_BUDGET ? fallback : undefined;
}

/**
 * Count the images one content list would still send to the model.
 * @param content - typed model content blocks; a missing list holds none.
 * @returns the number of image blocks without an `offloaded` mark.
 */
export function countRetained(content) {
	let count = 0;
	if (!Array.isArray(content)) return count;
	for (const block of content) {
		if (block?.type === 'image' && block.offloaded !== true) count += 1;
	}
	return count;
}

/**
 * Sum the retained images of several content lists.
 * @param contents - one content list per message, in model order.
 * @returns the total retained image count.
 */
export function countRetainedAll(contents) {
	let count = 0;
	for (const content of contents) count += countRetained(content);
	return count;
}

/**
 * Select the oldest retained image occurrences of model-ordered messages.
 *
 * Indexes count every image block of one message, including occurrences an
 * earlier decision already offloaded, because that is the coordinate DSH's
 * `image/offload` projection expects.
 *
 * @param entries - model-ordered `{ seq, content }` messages; assistant nodes are excluded by the caller.
 * @param count - how many retained occurrences to select; zero selects none.
 * @returns one target per touched message with strictly increasing indexes;
 *   fewer than `count` selections when the surface holds fewer retained images.
 */
export function selectOldest(entries, count) {
	const targets = [];
	let remaining = count;
	if (!Number.isSafeInteger(remaining) || remaining <= 0) return targets;
	for (const entry of entries) {
		if (remaining <= 0) break;
		if (!Array.isArray(entry.content)) continue;
		const indexes = [];
		let imageIndex = 0;
		for (const block of entry.content) {
			if (block?.type !== 'image') continue;
			const index = imageIndex;
			imageIndex += 1;
			if (block.offloaded === true) continue;
			indexes.push(index);
			remaining -= 1;
			if (remaining === 0) break;
		}
		if (indexes.length > 0) targets.push({ seq: entry.seq, imageIndexes: indexes });
	}
	return targets;
}

/**
 * Plan the trim that keeps a forthcoming request inside the route's budget.
 *
 * Room is made for the images the step is about to append plus `reserve`, so
 * one new picture does not immediately exceed the limit again.
 *
 * @param options.entries - current model-ordered surface messages.
 * @param options.pending - retained images the step's own messages add.
 * @param options.limit - the route's effective limit.
 * @param options.reserve - spare images kept below that limit.
 * @returns retained count, how many to offload, and the selected targets.
 */
export function planTrim({ entries, pending, limit, reserve }) {
	const retained = countRetainedAll(entries.map((entry) => entry.content));
	const keep = Math.max(MIN_BUDGET, limit - Math.max(0, reserve));
	const offload = Math.min(Math.max(0, retained + Math.max(0, pending) - keep), retained);
	if (offload === 0) return { retained, offload: 0, targets: [] };
	return { retained, offload, targets: selectOldest(entries, offload) };
}

/**
 * Plan the trim that repairs a request a provider rejected for its images.
 * @param options.entries - the failed request's model-ordered messages.
 * @param options.limit - the count the provider accepts.
 * @param options.reserve - spare images kept below that count.
 * @returns retained count, how many to offload, and the selected targets.
 */
export function planRecovery({ entries, limit, reserve }) {
	const retained = countRetainedAll(entries.map((entry) => entry.content));
	const keep = Math.max(0, limit - Math.max(0, reserve));
	const offload = Math.max(0, retained - keep);
	if (offload === 0) return { retained, offload: 0, targets: [] };
	return { retained, offload, targets: selectOldest(entries, offload) };
}

/**
 * Provider phrasings that name an images-per-request limit. Each capture
 * group is the limit itself.
 *
 * OpenAI-compatible gateways (vLLM and similar) reject an over-limit request
 * with a 400 body instead of DSH's own `IMAGE_OFFLOAD_REQUIRED`, so this text
 * is the only statement of the limit such a route ever makes.
 */
const LIMIT_PATTERNS = Object.freeze([
	/\bat most\s+(\d+)\s+image(?:\(s\)|s)?\b/i,
	/\b(?:maximum|max)(?:\s+(?:number|count))?(?:\s+of)?\s+(\d+)\s+images?\b/i,
	/\b(\d+)\s+images?\s+(?:is|are)\s+(?:the\s+)?(?:maximum|max)\b/i,
	/\bimages?\s+per\s+(?:prompt|request|message)\s*(?:is|of|:|must\s+be|=)?\s*(\d+)\b/i
]);

/** Failure codes that never describe an image-count limit. */
const NOT_AN_IMAGE_LIMIT = Object.freeze(new Set([
	'ABORTED',
	'AUTH',
	'CONTEXT_WINDOW_EXCEEDED',
	'INVALID_CREDENTIAL',
	'MISSING_CREDENTIAL',
	'QUOTA',
	'QUOTA_EXCEEDED',
	'RATE_LIMIT',
	'STREAM_CLOSED',
	'TIMEOUT',
	'TRANSPORT'
]));

/**
 * Extract the image count a provider rejection states, when it names one.
 * @param failure - `{ message, code?, status? }` provider facts, or anything thrown.
 * @returns the stated count, or undefined when this is not an image-limit failure.
 */
export function limitFromFailure(failure) {
	if (failure === null || typeof failure !== 'object') return undefined;
	const message = typeof failure.message === 'string' ? failure.message : '';
	if (message.length === 0) return undefined;
	if (typeof failure.code === 'string' && NOT_AN_IMAGE_LIMIT.has(failure.code)) return undefined;
	for (const pattern of LIMIT_PATTERNS) {
		const match = pattern.exec(message);
		if (match === null) continue;
		const limit = Number(match[1]);
		if (Number.isSafeInteger(limit) && limit >= 0) return limit;
	}
	return undefined;
}
