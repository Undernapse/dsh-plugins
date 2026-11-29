/**
 * Request resume — watch a model route and finish the turns that are stuck on it.
 *
 * A provider adapter retries a failed model request within a budget of its own
 * (five attempts inside about nine seconds by default). When that budget is
 * spent the failure is terminal: the turn ends with `This turn failed`, even
 * though a timeout or an outage usually clears later. Every conversation that
 * used the same provider and model is then stuck on the same cause.
 *
 * This plugin treats that as one problem per route, not one per conversation.
 * It records each failed turn under its `provider` and `model`, keeps a single
 * probe loop for that route, and — when a tiny probe request finally succeeds —
 * continues every conversation waiting on it. Fifty chats stuck on one dead
 * route cost one probe, and they all recover within the stagger.
 *
 * It resumes through the Session controller's own `prompt` with empty content,
 * which is exactly what the Continue button sends. That reuses the
 * controller's eligibility rule (a continuation is offered only for a
 * retryable failure of admitted human work) and its Agent resume path, so a
 * Session closed days ago comes back with its own preset rather than one this
 * plugin guessed.
 *
 * A restart can also orphan a turn without any failure: the process simply
 * stopped. Such a turn is closed after the fact as `interrupted`, or left open
 * in a log nobody read again, and the controller's Continue does not cover it
 * because its rule wants a retryable failure. The startup sweep therefore
 * continues those turns with a short user message — what the person would
 * have typed — on the Session's own preset.
 *
 * @module dsh-request-resume
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import {
	Continues,
	Pending,
	interruptionFromTail,
	isHopeless,
	isResumable,
	probeDelay,
	resolveConfig,
	watchLimit
} from './lib/watch.js';

/** Loader row name for diagnostics. */
export const name = 'request-resume';

/**
 * The services this plugin cannot work without: the model routes to probe, the
 * Agent registry that names a live Session's route, the stored-log reader that
 * supplies a Session's tail, and the controller whose Continue does the resuming.
 */
export const inject = ['agents', 'llm', 'sessionController', 'sessionPersistence'];

/** Render a failure code for a log line. */
function codeOf(failure) {
	return typeof failure?.code === 'string' ? failure.code : 'UNKNOWN';
}

/** Render one thrown value for a log line. */
function describe(error) {
	return error instanceof Error ? error.message : String(error);
}

/** The provider and model of a route, when both are named. */
function routeOf(config) {
	if (typeof config?.provider !== 'string' || typeof config?.model !== 'string') return undefined;
	return { provider: config.provider, model: config.model };
}

/**
 * Install the watcher.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {Record<string, unknown>} [config] - the row's config.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
	const policy = resolveConfig(config);
	// A trace file is the only way to see these decisions on a Host whose log
	// output is not captured, so it is available but off by default.
	const diag = (event) => {
		if (policy.diagnosticsFile === '') return;
		try {
			appendFileSync(policy.diagnosticsFile, `${new Date().toISOString()} ${JSON.stringify(event)}\n`);
		} catch {
			// A trace that cannot be written must never affect recovery.
		}
	};
	diag({ phase: 'apply', sweepOnStart: policy.sweepOnStart, codes: policy.resumeCodes });
	const pending = new Pending();
	const continues = new Continues(policy);
	/** Last activity stamp seen per Session, so a pass reads only what moved. */
	const inspected = new Map();
	/** The failure seq already acted on per Session, so it is attempted once. */
	const acted = new Map();
	/** The interrupted turn already continued per Session, so it is attempted once. */
	const resumedInterrupted = new Map();
	/** When the last interrupted turn was continued, for the stagger. */
	let lastInterruptedAt = 0;
	let scanning = false;
	/** @type {Map<string, {provider: string, model: string, timer: ReturnType<typeof setTimeout> | undefined, probes: number, startedAt: number, controller: AbortController | undefined}>} */
	const runs = new Map();
	const lifetime = new AbortController();

	ctx.effect(() => () => {
		lifetime.abort();
		continues.clear();
		inspected.clear();
		acted.clear();
		resumedInterrupted.clear();
		for (const run of runs.values()) {
			if (run.timer !== undefined) clearTimeout(run.timer);
			run.controller?.abort();
		}
		runs.clear();
	});

	/**
	 * Start watching one route, unless it is already being watched.
	 * @param {string} key - route key.
	 * @param {string} provider - provider route.
	 * @param {string} model - model id.
	 * @returns {void}
	 */
	function ensureRun(key, provider, model) {
		if (runs.has(key)) return;
		const run = { provider, model, timer: undefined, probes: 0, startedAt: Date.now(), controller: undefined };
		runs.set(key, run);
		schedule(key, run);
	}

	/**
	 * Arm the next probe of one route.
	 * @param {string} key - route key.
	 * @param {{timer: ReturnType<typeof setTimeout> | undefined, probes: number, startedAt: number, controller: AbortController | undefined}} run - the route's run.
	 * @returns {void}
	 */
	function schedule(key, run) {
		const reason = watchLimit(policy, run, Date.now());
		if (reason !== undefined) {
			giveUp(key, reason);
			return;
		}
		const delay = probeDelay(policy, run.probes + 1);
		run.timer = setTimeout(() => {
			run.timer = undefined;
			void probe(key, run);
		}, delay);
		// Never hold the process open just to keep watching a dead route.
		run.timer.unref?.();
	}

	/**
	 * Stop watching one route and leave its conversations to the user.
	 * @param {string} key - route key.
	 * @param {string} reason - why watching stopped.
	 * @returns {void}
	 */
	function giveUp(key, reason) {
		const run = runs.get(key);
		const provider = run?.provider ?? key;
		const model = run?.model ?? '';
		// Drain the group as well: a route that is given up on must re-arm from
		// scratch if a later failure lands on it, so the group cannot go stale.
		const waiting = pending.drain(key).length;
		runs.delete(key);
		ctx.logger.info(
			`request-resume: stopped watching ${provider}/${model} after ${reason}; `
			+ `${waiting} conversation(s) keep their failed turn`
		);
	}

	/**
	 * Send one tiny request to see whether the route answers again.
	 * @param {string} key - route key.
	 * @param {{provider: string, model: string, probes: number, startedAt: number, controller: AbortController | undefined}} run - the route's run.
	 * @returns {Promise<void>} when this probe settled and the next step was armed.
	 */
	async function probe(key, run) {
		if (lifetime.signal.aborted) return;
		const waiting = pending.size(key);
		if (waiting === 0) {
			runs.delete(key);
			return;
		}
		const { provider, model } = run;
		run.probes += 1;
		run.controller = new AbortController();
		const signal = AbortSignal.any([
			lifetime.signal,
			run.controller.signal,
			AbortSignal.timeout(policy.probeTimeoutMs)
		]);
		let failure;
		try {
			const stream = ctx.llm.stream({
				provider,
				model,
				messages: [{ role: 'user', content: [{ type: 'text', text: policy.probeText }] }],
				maxTokens: policy.probeMaxTokens,
				signal
			});
			for await (const chunk of stream) {
				if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
					failure = chunk.reason.failure;
				}
			}
		} catch (error) {
			// A thrown probe is unavailable too; a permanent code still stops watching.
			failure = { code: 'TRANSPORT', message: describe(error) };
		}
		// Disposal or a cancelled wait ends the run without another probe.
		if (lifetime.signal.aborted || !runs.has(key)) return;

		diag({ phase: 'probe', route: `${provider}/${model}`, failure: failure ?? 'ok' });
		if (failure === undefined) {
			ctx.logger.info(`request-resume: ${provider}/${model} answered again; continuing ${waiting} conversation(s)`);
			runs.delete(key);
			await continueAll(key);
			return;
		}
		if (isHopeless(policy, failure)) {
			giveUp(key, `${codeOf(failure)} cannot be fixed by retrying`);
			return;
		}
		ctx.logger.info(
			`request-resume: ${provider}/${model} still unavailable (${codeOf(failure)}); `
			+ `${waiting} conversation(s) waiting, probe ${run.probes}`
		);
		schedule(key, run);
	}

	/**
	 * Send Continue to every conversation waiting on one route, one at a time.
	 *
	 * The stagger keeps a recovered route from receiving the whole backlog in
	 * one burst, which is what a rate limit would punish.
	 * @param {string} key - route key.
	 * @returns {Promise<void>} when the group settled.
	 */
	async function continueAll(key) {
		const waiting = pending.drain(key);
		for (const [index, entry] of waiting.entries()) {
			if (lifetime.signal.aborted) break;
			if (index > 0 && policy.resumeIntervalMs > 0) {
				await new Promise((resolve) => {
					const timer = setTimeout(resolve, policy.resumeIntervalMs);
					timer.unref?.();
				});
			}
			await continueOne(entry);
		}
	}

	/**
	 * Ask the Session controller to continue one conversation.
	 *
	 * An empty prompt is the Continue the interface would send; the controller
	 * refuses it unless the Session is still idle on that exact failure, which
	 * is the check that keeps a manual retry from being continued twice.
	 * @param {{sessionId: string, provider: string, model: string, failureSeq: number}} entry - the waiting conversation.
	 * @returns {Promise<void>} when this continuation settled.
	 */
	async function continueOne(entry) {
		try {
			diag({ phase: 'continue-attempt', session: entry.sessionId });
			await ctx.sessionController.prompt({
				sessionId: entry.sessionId,
				requestId: randomUUID(),
				mode: 'queue',
				content: []
			}, lifetime.signal);
			diag({ phase: 'continue-ok', session: entry.sessionId });
			// Count only accepted continues: a refused one changed nothing.
			continues.spend(entry.sessionId, Date.now());
			ctx.logger.info(
				`request-resume: continued ${entry.sessionId} on ${entry.provider}/${entry.model} `
				+ `after its failed turn ${entry.failureSeq}`
			);
		} catch (error) {
			diag({ phase: 'continue-failed', session: entry.sessionId, error: describe(error) });
			// No longer idle on that failure, no longer continuable, or the
			// Session went away: nothing to repair, so the entry stays dropped.
			ctx.logger.info(
				`request-resume: did not continue ${entry.sessionId}: ${describe(error)}`
			);
		}
	}

	ctx.on('session/event', (session, event) => {
		if (event.type !== 'turn/end') return;
		const reason = event.data.reason;
		const failure = reason.kind === 'error' ? reason.error : undefined;
		// Any other ending supersedes an earlier failure: the conversation moved
		// on, so continuing it would replay work the user already restarted.
		// A turn that completed also clears its continue history, so a later and
		// unrelated outage is still covered.
		if (failure === undefined || !isResumable(policy, failure)) {
			pending.drop(session.id);
			if (reason.kind === 'completed') continues.reset(session.id);
			return;
		}
		// A route that recovers and immediately fails again must not continue the
		// same conversation forever; the route budgets alone cannot see that.
		const allowed = continues.allow(session.id, Date.now());
		if (!allowed.allowed) {
			ctx.logger.info(
				`request-resume: ${session.id} already continued ${allowed.used} time(s); `
				+ 'leaving its failed turn to the user'
			);
			return;
		}
		const route = routeOf(session.requestHeader()?.config);
		if (route === undefined) return;
		// A pass must not attempt the same failure again.
		acted.set(session.id, event.seq);
		const { key, isNewRoute } = pending.record({
			sessionId: session.id,
			provider: route.provider,
			model: route.model,
			failureSeq: event.seq,
			since: Date.now()
		});
		ctx.logger.info(
			`request-resume: ${session.id} failed on ${route.provider}/${route.model} (${codeOf(failure)}); `
			+ `${pending.size(key)} waiting on that route`
		);
		if (isNewRoute) ensureRun(key, route.provider, route.model);
	});

	/**
	 * Look for conversations whose last turn failed.
	 *
	 * A pass lists Session summaries, then reads a bounded tail of each Session
	 * that moved since the previous pass. Nothing walks a whole log, and a
	 * conversation that has not changed is never read twice: that is what makes
	 * a 30-second watchdog affordable on a large archive.
	 * @param {{lookback: number, cutoff: number, onlyLive: boolean}} options - how far back to look and how deep to read.
	 * @returns {Promise<void>} when the pass settled.
	 */
	async function scan({ lookback, cutoff, onlyLive }) {
		const listed = await ctx.sessionController.list({}, lifetime.signal);
		const summaries = listed.items ?? [];
		diag({ phase: 'scan', onlyLive, listed: summaries.length, lookback });
		const startedAt = Date.now();
		let read = 0;
		for (const summary of summaries) {
			if (lifetime.signal.aborted) return;
			// A subagent child is not a conversation the user can continue.
			if (summary.origin === 'subagent' || summary.blank) continue;
			// A running turn has no final failure yet; it is reconsidered once idle.
			if (summary.running) continue;
			if (onlyLive && !summary.agentAvailable) continue;
			// "Recently active": the Session itself says when it last moved.
			if (summary.updatedAt < cutoff) continue;
			if (inspected.get(summary.sessionId) === summary.updatedAt) continue;
			if (read >= policy.sweepMaxSessions || Date.now() - startedAt >= policy.sweepMaxMs) {
				ctx.logger.info(`request-resume: scan stopped after ${read} Sessions (${policy.sweepMaxMs} ms)`);
				break;
			}
			read += 1;
			const events = await readTail(summary, lookback);
			const failed = events === undefined ? undefined : failureFromTail(events, summary.sessionId, cutoff);
			inspected.set(summary.sessionId, summary.updatedAt);
			diag({ phase: 'candidate', session: summary.sessionId, failed: failed ?? null });
			if (failed === undefined) {
				// A turn the Harness never finished is a restart's leftover, not a
				// route failure: nothing to probe, so it is continued directly.
				let interrupted = onlyLive || !policy.resumeInterrupted || events === undefined
					? undefined
					: interruptionFromTail(events, cutoff);
				// The window can end inside one long turn whose start sits further
				// back. Read deeper once before deciding that nothing is orphaned.
				if (interrupted === undefined && events !== undefined && !onlyLive && policy.resumeInterrupted
					&& !events.some(event => event.type === 'turn/end')) {
					const deeper = await readTail(summary, Math.min(policy.sweepLookbackEvents * 8, 5000));
					interrupted = deeper === undefined ? undefined : interruptionFromTail(deeper, cutoff);
				}
				if (interrupted !== undefined
					&& resumedInterrupted.get(summary.sessionId) !== interrupted.seq
					&& !isRunning(summary.sessionId)) {
					await staggerInterrupted();
					resumedInterrupted.set(summary.sessionId, interrupted.seq);
					diag({ phase: 'interrupted-continue', session: summary.sessionId, turn: interrupted.turn ?? null });
					await continueInterrupted(summary.sessionId, interrupted);
				}
				// Nothing left to repair: forget what we did to this conversation.
				acted.delete(summary.sessionId);
				continue;
			}
			// One conversation, one attempt per failure: a refused Continue must
			// not be retried on every pass.
			if (acted.get(summary.sessionId) === failed.failureSeq) continue;
			acted.set(summary.sessionId, failed.failureSeq);
			const { key, isNewRoute } = pending.record({ ...failed, sessionId: summary.sessionId, since: Date.now() });
			ctx.logger.info(
				`request-resume: ${summary.sessionId} is failed on ${failed.provider}/${failed.model} `
				+ `(${failed.code}); ${pending.size(key)} waiting on that route`
			);
			if (isNewRoute) ensureRun(key, failed.provider, failed.model);
		}
	}

	/**
	 * Read the tail of one Session's stored log.
	 * @param {{sessionId: string}} summary - the Session to inspect.
	 * @param {number} lookback - most events to read from the end.
	 * @returns {Promise<readonly object[] | undefined>} the events, oldest first.
	 */
	async function readTail(summary, lookback) {
		const sessionId = summary.sessionId;
		let handle;
		try {
			const stat = await ctx.sessionPersistence.stat(sessionId, { signal: lifetime.signal });
			if (stat === undefined || stat.formatStatus === 'migration-required') return undefined;
			const end = stat.eventCount;
			if (end === undefined || end <= 0) return undefined;
			const length = Math.min(end, Math.max(1, lookback));
			handle = await ctx.sessionPersistence.open(sessionId, 'read', { signal: lifetime.signal });
			const { events } = await handle.read(end - length, length, { signal: lifetime.signal });
			return events;
		} catch (error) {
			// A Session that moved to a newer format, or a torn log, is skipped:
			// one unreadable log must not stop the scan.
			ctx.logger.warn(`request-resume: could not inspect ${sessionId}: ${describe(error)}`);
			return undefined;
		} finally {
			await handle?.close();
		}
	}

	/**
	 * Whether a live Agent is running a turn in this Session right now.
	 *
	 * The listed summary is a snapshot taken before the logs were read, and a
	 * sweep may then run for several seconds. Re-reading the Agent right before
	 * the prompt keeps a turn the user just started from being mistaken for an
	 * orphan and having a message injected into live work.
	 * @param {string} sessionId - the Session to check.
	 * @returns {boolean} whether a turn is live.
	 */
	function isRunning(sessionId) {
		return ctx.agents.get(sessionId)?.status === 'running';
	}

	/**
	 * Space interrupted continues like route Continues, so a restart that
	 * orphaned many turns does not start them all in one burst.
	 * @returns {Promise<void>} when the wait is over.
	 */
	async function staggerInterrupted() {
		if (policy.resumeIntervalMs <= 0) return;
		const now = Date.now();
		const wait = lastInterruptedAt === 0 ? 0 : lastInterruptedAt + policy.resumeIntervalMs - now;
		lastInterruptedAt = now + Math.max(0, wait);
		if (wait <= 0) return;
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, wait);
			timer.unref?.();
		});
	}

	/**
	 * Continue one turn the Harness never finished.
	 *
	 * The controller's empty Continue is not available here: its eligibility
	 * rule accepts only a retryable failure, and a crash-orphaned turn ends as
	 * `interrupted` or not at all. A short user message is what the person would
	 * have typed, and it starts a normal turn on the Session's own preset.
	 * @param {string} sessionId - the Session to continue.
	 * @param {{seq: number, turn?: number}} interrupted - the interruption facts.
	 * @returns {Promise<void>} when this continuation settled.
	 */
	async function continueInterrupted(sessionId, interrupted) {
		try {
			await ctx.sessionController.prompt({
				sessionId,
				requestId: randomUUID(),
				mode: 'queue',
				content: [{ type: 'text', text: policy.interruptedText }]
			}, lifetime.signal);
			ctx.logger.info(
				`request-resume: continued ${sessionId} after its interrupted turn ${interrupted.turn ?? '?'}`
			);
		} catch (error) {
			// Archive, a live Agent, or a missing preset: nothing to repair here.
			ctx.logger.info(`request-resume: did not continue interrupted ${sessionId}: ${describe(error)}`);
		}
	}

	/**
	 * Decide whether the tail of a log ends in a failure worth continuing.
	 *
	 * The decision uses the last few events only; the route comes from the live
	 * Agent when there is one, so a running Session needs no header lookup.
	 * @param {readonly object[]} events - the tail, oldest first.
	 * @param {string} sessionId - the Session.
	 * @param {number} cutoff - oldest acceptable failure time.
	 * @returns {{provider: string, model: string, failureSeq: number, code: string} | undefined} the failure facts.
	 */
	function failureFromTail(events, sessionId, cutoff) {
		const ending = events.findLast(event => event.type === 'turn/end');
		if (ending === undefined || ending.time < cutoff) return undefined;
		const reason = ending.data?.reason;
		if (reason?.kind !== 'error' || !isResumable(policy, reason.error)) return undefined;
		const route = routeOf(ctx.agents.get(sessionId)?.session.requestHeader()?.config)
			?? routeOf(events.findLast(event => event.type === 'request/header' && event.seq < ending.seq)?.data?.header?.config);
		if (route === undefined) return undefined;
		return { ...route, failureSeq: ending.seq, code: codeOf(reason.error) };
	}

	/**
	 * Run one pass, skipping it when the previous pass is still reading.
	 * @param {object} options - pass options.
	 * @returns {void}
	 */
	function pass(options) {
		if (scanning) return;
		scanning = true;
		void scan(options)
			.catch((error) => { ctx.logger.warn(`request-resume: scan failed: ${describe(error)}`); })
			.finally(() => { scanning = false; });
	}

	if (policy.sweepOnStart) {
		pass({ lookback: policy.sweepLookbackEvents, cutoff: Date.now() - policy.sweepDays * 86400000, onlyLive: false });
	}
	if (policy.rescanIntervalMs > 0) {
		const timer = setInterval(() => {
			pass({ lookback: policy.tailEvents, cutoff: Date.now() - policy.recentActiveMs, onlyLive: true });
		}, policy.rescanIntervalMs);
		// Watching must never hold the process open.
		timer.unref?.();
		ctx.effect(() => () => clearInterval(timer));
	}
}
