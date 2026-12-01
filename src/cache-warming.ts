// Refresh opted-in Anthropic Messages prefixes without adding conversation work.
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { Models } from "@earendil-works/pi-ai/models";
import { compile, int, obj, opt } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import { captureMessagesReplay, refreshMessages } from "./cache-warming-messages.ts";
import type { MessagesReplay } from "./cache-warming-messages.ts";

const routePolicy = obj({ ttlSeconds: int({ minimum: 30, maximum: 1800 }) });

/** Only supported Messages provider routes can opt in. */
export const cacheWarmingSettings = obj({ anthropic: opt(routePolicy), "github-copilot": opt(routePolicy) });

export type CacheWarmingSettings = Static<typeof cacheWarmingSettings>;
const supportedSettings = compile(cacheWarmingSettings);

type Request = Parameters<Models["streamSimple"]>;
type Fetch = typeof globalThis.fetch;
type Candidate = { abort: AbortController; timer?: ReturnType<typeof setTimeout> };
type Clock = { wall: number; monotonic: number };

const maxCandidates = 32;
const maxAgeMs = 30 * 60_000;
const timeoutMs = 10_000;

/** Observe eligible real model requests and refresh at most one prefix at a time. */
export function openCacheWarming(models: Models, settings: CacheWarmingSettings | undefined) {
	if (settings !== undefined && !supportedSettings.check(settings)) {
		throw new Error("Invalid cache warming settings");
	}
	const candidates = new Map<string, Candidate>();
	const capture = new AsyncLocalStorage<(input: Parameters<Fetch>[0], init?: RequestInit) => void>();
	const observers = new WeakMap<Fetch, Fetch>();
	let closed = false;
	let pending: Promise<void> | undefined;
	const wrapped =
		settings?.anthropic || settings?.["github-copilot"]
			? new Proxy(models, {
					get(target, property: keyof Models) {
						return property === "streamSimple" ? stream : target[property].bind(target);
					},
				})
			: models;

	return {
		models: wrapped,
		close: () => {
			closed = true;
			for (const candidate of candidates.values()) {
				cancel(candidate);
			}
			candidates.clear();
			return pending;
		},
	};

	function stream(...request: Request) {
		const [model, prepared, options] = request;
		if (closed || !options?.sessionId) {
			return models.streamSimple(...request);
		}
		const session = options.sessionId;
		const previous = candidates.get(session);
		if (previous) {
			cancel(previous);
			candidates.delete(session);
		}
		const route = model.provider;
		if (
			(route !== "anthropic" && route !== "github-copilot") ||
			model.api !== "anthropic-messages" ||
			!model.id.startsWith("claude-")
		) {
			return models.streamSimple(...request);
		}
		const policy = settings?.[route];
		if (!policy || options.cacheRetention === "none" || candidates.size >= maxCandidates) {
			return models.streamSimple(...request);
		}
		const candidate: Candidate = { abort: new AbortController() };
		candidates.set(session, candidate);
		const transport = options.fetch ?? globalThis.fetch;
		let replay: MessagesReplay | undefined;
		let started: Clock | undefined;
		const response = capture.run(
			(input, init) => {
				started = clock();
				replay = captureMessagesReplay(route, model.id, input, init);
			},
			() => models.streamSimple(model, prepared, { ...options, fetch: observe(transport) }),
		);
		void response
			.result()
			.then((answer) => {
				const cacheTokens = answer.usage.cacheRead + answer.usage.cacheWrite;
				if (
					!current() ||
					!replay ||
					!started ||
					options.signal?.aborted ||
					cacheTokens === 0 ||
					answer.stopReason === "aborted" ||
					answer.stopReason === "error" ||
					(answer.responseModel !== undefined && answer.responseModel !== model.id)
				) {
					finish();
					return;
				}
				const ttl = Math.min(policy.ttlSeconds * 1000, replay.ttlMs);
				run(replay, started, ttl, cacheTokens);
			}, finish)
			.catch(finish);
		return response;

		function run(wire: MessagesReplay, original: Clock, ttl: number, cacheTokens: number) {
			const delay = Math.min(ttl * 0.9, ttl - 10_000);
			schedule(original);

			function allowed(last: Clock) {
				return (
					current() &&
					elapsed(last) < ttl &&
					elapsed(original) < maxAgeMs &&
					original.wall + elapsed(original) + timeoutMs < wire.credentialDeadline
				);
			}

			function schedule(last: Clock) {
				const remaining = Math.max(0, delay - elapsed(last));
				if (!allowed(last) || elapsed(original) + remaining >= maxAgeMs) {
					finish();
					return;
				}
				candidate.timer = setTimeout(() => {
					if (pending || !allowed(last)) {
						finish();
						return;
					}
					pending = refresh(last).finally(() => {
						pending = undefined;
					});
				}, remaining);
				candidate.timer.unref();
			}

			async function refresh(last: Clock) {
				try {
					const signal = AbortSignal.any([candidate.abort.signal, AbortSignal.timeout(timeoutMs)]);
					const now = clock();
					const reused = await refreshMessages(
						wire,
						(input, init) => {
							if (!allowed(last)) {
								throw new Error("Cache warming deadline passed");
							}
							return transport(input, init);
						},
						signal,
					);
					if (reused > 0 && reused >= cacheTokens - 1024) {
						schedule(now);
					} else {
						finish();
					}
				} catch {
					finish();
				}
			}
		}

		function current() {
			return !closed && candidates.get(session) === candidate;
		}

		function finish() {
			if (current()) {
				candidates.delete(session);
			}
		}
	}

	function observe(transport: Fetch): Fetch {
		const existing = observers.get(transport);
		if (existing) {
			return existing;
		}
		// Pi keys its federated SDK-client cache on fetch identity. Reuse a wrapper per transport.
		const observed: Fetch = (input, init) => {
			capture.getStore()?.(input, init);
			return transport(input, init);
		};
		observers.set(transport, observed);
		return observed;
	}
}

function cancel(candidate: Candidate) {
	clearTimeout(candidate.timer);
	candidate.abort.abort();
}

function clock(): Clock {
	return { wall: Date.now(), monotonic: performance.now() };
}

function elapsed(since: Clock): number {
	// Monotonic time protects against wall-clock correction; wall time includes host suspend.
	return Math.max(Date.now() - since.wall, performance.now() - since.monotonic);
}
