/**
 * Image offload — keep every model request within the image limit its route accepts.
 *
 * A route that accepts images can refuse a request carrying too many of them,
 * for example a vLLM gateway answering:
 *
 *     400 At most 25 image(s) may be provided in one prompt. (parameter=image)
 *
 * DSH's own adapters state that overflow as `IMAGE_OFFLOAD_REQUIRED`, which the
 * shipped `@deepseek-ai/dsh-compaction-image-offload` plugin already repairs.
 * A gateway error does not: it is an ordinary `INVALID_REQUEST`, so the whole
 * turn fails no matter what the agent was doing.
 *
 * This plugin closes both gaps without throwing anything away. It learns the
 * limit each route accepts — from its configuration, its own error, or a
 * `providerLimits` override — and before each request records one durable
 * `image/offload` decision for the oldest images that no longer fit. DSH's
 * projection renders those as a bookmark carrying the attachment name, its id,
 * and its read-only local path, so the model can re-open a picture with
 * `read_image` whenever it still needs it.
 *
 * @module dsh-image-offload
 */

import {
	countRetainedAll,
	limitFromFailure,
	planRecovery,
	planTrim,
	resolveConfig,
	routeLimit,
	selectOldest
} from './lib/plan.js';

export const name = 'image-offload';
export const inject = ['agents', 'sessions'];

/** Durable event type owned by `@deepseek-ai/dsh-compaction-image-offload`. */
const IMAGE_OFFLOAD = 'image/offload';

/** Failure code DSH's adapters use when a request carries too many images. */
const IMAGE_OFFLOAD_REQUIRED = 'IMAGE_OFFLOAD_REQUIRED';

/** Surface event types that may carry input images. */
const IMAGE_BEARING = new Set(['user/message', 'tool/result']);

// ---------------------------------------------------------------------------
// Fallback projection
//
// The shipped image-offload plugin registers this projection, and a profile
// that keeps it never reaches this copy. The fallback exists so this plugin
// still works in a profile that disables that plugin: replaying a session that
// contains our `image/offload` events must stay possible.
// ---------------------------------------------------------------------------

/** Deep-freeze one JSON value. */
function deepFreeze(value) {
	if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
	for (const child of Object.values(value)) deepFreeze(child);
	return Object.freeze(value);
}

/** Whether a durable value is a JSON object. */
function isRecord(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a durable occurrence index or sequence is canonical. */
function isIndex(value) {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

/**
 * Mark selected image occurrences of one message as permanently offloaded.
 * @param message - message projected so far.
 * @param indexes - nonempty, strictly increasing depth-first image indexes.
 * @returns an immutable message with the same identity and selected images marked.
 * @throws when a selected occurrence is missing or already offloaded.
 */
function offloadMessageImages(message, indexes) {
	let imageIndex = 0;
	let selected = 0;
	let content;
	for (const [index, block] of message.content.entries()) {
		let projected = block;
		if (block.type === 'image') {
			if (imageIndex === indexes[selected]) {
				if (block.offloaded === true) {
					throw new Error(`image/offload: image index ${imageIndex} is already offloaded`);
				}
				projected = { ...block, offloaded: true };
				selected += 1;
			}
			imageIndex += 1;
		}
		if (projected !== block) content ??= message.content.slice(0, index);
		content?.push(projected);
	}
	if (selected !== indexes.length) {
		throw new Error(`image/offload: image index ${indexes[selected]} does not exist`);
	}
	return deepFreeze({ ...message, content: content ?? message.content });
}

/** Atomic validation and reconstruction shared by live sessions and detached replay. */
export const imageOffloadProjection = {
	type: IMAGE_OFFLOAD,
	project(event, context) {
		const data = event.data;
		if (!isRecord(data) || Object.keys(data).length !== 1
			|| !Array.isArray(data.targets) || data.targets.length === 0) {
			throw new Error('image/offload: data must contain a nonempty targets array');
		}
		const messages = new Map();
		const nodes = new Set(context.nodes);
		for (const target of data.targets) {
			if (!isRecord(target) || Object.keys(target).length !== 2 || !isIndex(target.seq)
				|| !Array.isArray(target.imageIndexes) || target.imageIndexes.length === 0) {
				throw new Error('image/offload: each target must contain a seq and nonempty imageIndexes');
			}
			const seq = target.seq;
			if (messages.has(seq)) throw new Error(`image/offload: duplicate target seq ${seq}`);
			if (!nodes.has(seq)) throw new Error(`image/offload: target seq ${seq} is not a current surface node`);
			const source = context.events[seq - context.baseSeq];
			if (source?.type !== 'user/message' && source?.type !== 'tool/result') {
				throw new Error(`image/offload: target seq ${seq} must be user/message or tool/result`);
			}
			let previous = -1;
			for (const index of target.imageIndexes) {
				if (!isIndex(index) || index <= previous) {
					throw new Error('image/offload: imageIndexes must be strictly increasing non-negative safe integers');
				}
				previous = index;
			}
			const message = context.messages.get(seq)
				?? (source.type === 'user/message' ? source.data : source.data.message);
			messages.set(seq, offloadMessageImages(message, target.imageIndexes));
		}
		return messages;
	}
};

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/** One-line diagnostic for a caught value. */
function describe(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Every loader entry's options.
 *
 * The Cordis Loader service keeps entries in its `store` (id → entry), and
 * each entry holds `options` (`{ name, config }`). Anything else that offers
 * `entries()` is accepted too, so a Host that exposes the tree differently
 * still lets the plugin read the adapters' declarations.
 *
 * @param loader - the `loader` service, when the profile mounted one.
 * @returns the entry options, in no particular order.
 */
function entryOptions(loader) {
	if (loader === null || typeof loader !== 'object') return [];
	if (loader.store !== null && typeof loader.store === 'object') {
		return Object.values(loader.store).map((entry) => entry?.options).filter((options) => options !== undefined);
	}
	if (typeof loader.entries === 'function') {
		return [...loader.entries()].map((entry) => entry?.options).filter((options) => options !== undefined);
	}
	return [];
}

/**
 * Read the image limit an adapter declares in its own configuration.
 * @param ctx - the plugin context.
 * @param provider - provider route id.
 * @returns the declared limit, or undefined when the adapter states none.
 */
function declaredLimit(ctx, provider) {
	if (typeof provider !== 'string' || provider.length === 0) return undefined;
	try {
		for (const options of entryOptions(ctx.get('loader'))) {
			const config = options?.config;
			if (config === null || typeof config !== 'object') continue;
			let limit;
			if (options.name === '@deepseek-ai/dsh-llm-pi-ai') {
				limit = config.providers?.[provider]?.maxRequestImages;
			} else if (options.name === '@deepseek-ai/dsh-llm-deepseek') {
				limit = typeof config.providers === 'object' && config.providers !== null
					? config.providers[provider]?.maxImagesPerRequest
					: config.maxImagesPerRequest;
			} else {
				continue;
			}
			if (Number.isSafeInteger(limit) && limit >= 1) return limit;
		}
	} catch (error) {
		ctx.logger.warn(`image-offload: cannot read the ${provider} image limit: ${describe(error)}`);
	}
	return undefined;
}

/**
 * Mount proactive trimming and provider-error recovery.
 * @param ctx - the plugin context.
 * @param rawConfig - the row's configuration, omitted for every default.
 */
export function apply(ctx, rawConfig) {
	const config = resolveConfig(rawConfig);
	/** Limits each route stated in its own rejection, remembered for this process. */
	const learned = new Map();
	/** Recoveries already spent, keyed by the turn signal that covers the request. */
	const recoveries = new Map();

	// The shipped image-offload plugin registers the same projection. Register
	// ours only when no owner is present, so a profile that disables it still
	// replays the events this plugin writes.
	const ensureProjection = () => {
		if (ctx.sessions.messageProjections.some((projection) => projection.type === IMAGE_OFFLOAD)) return;
		try {
			ctx.sessions.registerMessageProjection(imageOffloadProjection);
		} catch (error) {
			// Another plugin owns the event type; its definition is authoritative.
			ctx.logger.info(`image-offload: keeping the registered ${IMAGE_OFFLOAD} projection (${describe(error)})`);
		}
	};
	ensureProjection();

	/**
	 * Model-ordered image-bearing messages of a session surface.
	 * @param session - the session whose surface is read.
	 * @param seqs - surface sequences to consider; defaults to the whole surface.
	 * @returns `{ seq, content }` entries in surface order.
	 */
	const imageEntries = (session, seqs = session.surface.nodes) => {
		const entries = [];
		for (const seq of seqs) {
			const event = session.eventAt(seq);
			if (event === undefined || !IMAGE_BEARING.has(event.type)) continue;
			const message = session.deriveEventMessage(event);
			if (message === null) continue;
			entries.push({ seq, content: message.content });
		}
		return entries;
	};

	/**
	 * Record one durable offload decision.
	 * @param session - session whose next request applies the decision.
	 * @param targets - selected occurrences, in model order.
	 */
	const offload = (session, targets) => {
		ensureProjection();
		session.append(IMAGE_OFFLOAD, { targets });
	};

	/**
	 * Resolve the image limit for one route: provider truth first.
	 * @param provider - provider route id.
	 * @returns the effective limit, or undefined when nothing is known.
	 */
	const limitOf = (provider) => routeLimit({
		explicit: config.providerLimits[provider],
		declared: declaredLimit(ctx, provider),
		learned: learned.get(provider),
		fallback: config.maxImages
	});

	/**
	 * Remember the tightest count a route has stated.
	 * @param provider - provider route id.
	 * @param limit - the images per request the route accepts.
	 * @returns whether this is a new or tighter fact.
	 */
	const learn = (provider, limit) => {
		if (typeof provider !== 'string' || provider.length === 0) return false;
		if (!Number.isSafeInteger(limit) || limit < 0) return false;
		const previous = learned.get(provider);
		if (previous !== undefined && limit >= previous) return false;
		learned.set(provider, limit);
		ctx.logger.info(`image-offload: ${provider} accepts at most ${limit} image(s); applying it from now on`);
		return true;
	};

	/**
	 * Keep the forthcoming request within the route's image budget.
	 * @param session - session about to build a request.
	 * @param pending - retained images the step's own messages add.
	 * @param provider - route the request will use.
	 * @returns how many occurrences were offloaded.
	 */
	const trim = (session, pending, provider) => {
		const limit = limitOf(provider);
		if (limit === undefined) return 0;
		const plan = planTrim({ entries: imageEntries(session), pending, limit, reserve: config.reserve });
		if (plan.offload === 0 || plan.targets.length === 0) return 0;
		offload(session, plan.targets);
		ctx.logger.info(
			`image-offload: offloaded ${plan.offload} oldest image(s) before the request; `
			+ `${plan.retained - plan.offload + pending} fit the ${limit}-image limit`
		);
		return plan.offload;
	};

	/**
	 * Repair one rejected request by offloading what does not fit.
	 * @param session - session whose failed request is being repaired.
	 * @param seqs - message events of the failed request, in model order.
	 * @param failure - rendered provider facts.
	 * @param provider - route the failed request used.
	 * @returns whether a durable decision was recorded, so the request can be retried.
	 */
	const recover = (session, seqs, failure, provider) => {
		const entries = imageEntries(session, seqs);
		const stated = limitFromFailure(failure);
		if (stated !== undefined) learn(provider, stated);
		const adapterWants = failure?.offloadImages;
		if (stated === undefined && Number.isSafeInteger(adapterWants) && adapterWants > 0) {
			// DSH's adapter names its own exact overflow in request order; honor it.
			const targets = selectOldest(entries, adapterWants);
			if (targets.length === 0) return false;
			learn(provider, Math.max(0, countRetainedAll(entries.map((entry) => entry.content)) - adapterWants));
			offload(session, targets);
			ctx.logger.info(`image-offload: the route asked for ${adapterWants} more offload(s); retrying`);
			return true;
		}
		const limit = stated ?? limitOf(provider);
		if (limit === undefined) return false;
		const plan = planRecovery({ entries, limit, reserve: config.reserve });
		if (plan.offload === 0 || plan.targets.length === 0) return false;
		offload(session, plan.targets);
		ctx.logger.info(
			`image-offload: the route accepts at most ${limit} image(s); offloaded ${plan.offload} oldest `
			+ `and retrying with ${plan.retained - plan.offload}`
		);
		return true;
	};

	/**
	 * Spend one of the current turn's recoveries.
	 *
	 * The turn's abort signal is the one handle shared by every attempt of the
	 * request it covers — retries keep it, a new turn gets another one — so it
	 * bounds repair without letting one hostile request retry forever.
	 *
	 * @param signal - the failing request's turn signal.
	 * @param session - session whose request failed, for the final warning.
	 * @returns whether another recovery may run.
	 */
	const spendRecovery = (signal, session) => {
		const key = signal ?? session;
		const spent = recoveries.get(key) ?? 0;
		if (spent >= config.maxRecoveries) return false;
		recoveries.set(key, spent + 1);
		// Sessions outlive their turns; drop entries whose turn is over.
		if (recoveries.size > 32) {
			for (const [entry, count] of recoveries) {
				if (entry !== key && (entry === session || entry.aborted === true || count >= config.maxRecoveries)) {
					recoveries.delete(entry);
				}
			}
		}
		return true;
	};

	ctx.on('agent/pre-step', async ({ agent, messages, signal, modelSelection }, next) => {
		const decision = await next();
		if (decision.kind === 'reject' || !config.proactive || signal.aborted) return decision;
		try {
			const pending = countRetainedAll((decision.messages ?? messages).map((message) => message.content));
			trim(agent.session, pending, modelSelection?.provider);
		} catch (error) {
			// A failed trim must never fail the step; recovery can still repair a
			// request the untrimmed surface sends.
			ctx.logger.warn(`image-offload: proactive trim failed: ${describe(error)}; continuing the step`);
		}
		return decision;
	});

	ctx.on('agent/request-error', async ({ agent, failure, provider, signal }, next) => {
		if (!config.recover || signal.aborted) return next();
		const adapterWants = failure?.offloadImages;
		const limitError = limitFromFailure(failure) !== undefined
			|| (Number.isSafeInteger(adapterWants) && adapterWants > 0);
		if (!limitError) return next();
		if (!spendRecovery(signal, agent.session)) {
			ctx.logger.warn(
				`image-offload: ${provider ?? 'the route'} still refuses the images after ${config.maxRecoveries} `
				+ 'recoveries; reporting the failure'
			);
			return next();
		}
		try {
			if (!recover(agent.session, agent.session.surface.nodes, failure, provider)) return next();
		} catch (error) {
			ctx.logger.warn(`image-offload: recovery failed: ${describe(error)}; keeping the original error`);
			return next();
		}
		return { kind: 'retry' };
	});

	ctx.on('compaction/summary-error', ({ session, sourceEventSeqs, error, signal }, next) => {
		if (!config.recover || signal?.aborted === true) return next();
		const failure = error?.failure ?? error;
		if (limitFromFailure(failure) === undefined
			&& !(Number.isSafeInteger(failure?.offloadImages) && failure.offloadImages > 0)) return next();
		try {
			const provider = session.requestHeader()?.config?.provider;
			return recover(session, sourceEventSeqs, failure, provider);
		} catch (caught) {
			ctx.logger.warn(`image-offload: summary recovery failed: ${describe(caught)}; keeping the original error`);
			return next();
		}
	});
}
