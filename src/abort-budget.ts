/**
 * Cancellation and time limits for a conversion (`signal` / `timeoutMs`).
 *
 * Replay is synchronous CPU work, so a timer or an `abort()` from another
 * task can only be observed if the work stops to let the event loop run.
 * Two mechanisms cover that:
 *
 * - {@link checkBudget} runs at every record (and in a few long inner loops)
 *   and throws once the signal is aborted or the `timeoutMs` deadline has
 *   passed. A deadline needs no event loop: it is compared with the clock.
 * - The record loops are generators; when the caller supplied a `signal`
 *   they yield to the event loop about every {@link SLICE_MS} ms
 *   ({@link yieldDue}), which is what lets `AbortSignal.timeout()` timers
 *   and `controller.abort()` calls from other tasks fire mid-replay. Without
 *   a `signal` nothing yields until memory has to be let go
 *   ({@link requestPause}, {@link countPixels}), so replay of an ordinary
 *   file stays one uninterrupted run.
 *
 * Once a budget trips it stays tripped, and {@link runSliced} rethrows the
 * reason after the slice even if a `catch` inside the replay swallowed the
 * first throw, so an abort can never be mistaken for a "not a valid
 * metafile" `null`.
 *
 * @module abort-budget
 */

/** How long replay runs before it yields to the event loop (with a `signal`). */
const SLICE_MS = 16;

/** The cancellation options of a conversion. */
export interface BudgetOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
}

/** One conversion's limits; shared by the nested conversions it starts. */
export class Budget {
	readonly signal: AbortSignal | undefined;
	private deadline: number;
	private readonly timeoutMs: number | undefined;
	/** True when the record loops should yield to the event loop. */
	readonly yields: boolean;
	sliceStart = 0;
	/** The rejection reason once the budget has run out. */
	private reason: { value: unknown } | null = null;

	constructor(options: BudgetOptions) {
		this.signal = options.signal;
		this.timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs >= 0 ? options.timeoutMs : undefined;
		this.deadline = this.timeoutMs === undefined ? Infinity : performance.now() + this.timeoutMs;
		this.yields = !!this.signal;
	}

	/** Throws the rejection reason when the signal is aborted or the time is up. */
	check(): void {
		if (this.reason) {
			throw this.reason.value;
		}
		if (this.signal?.aborted) {
			this.reason = { value: this.signal.reason };
		} else if (performance.now() > this.deadline) {
			this.reason = { value: timeoutError() };
		} else {
			return;
		}
		throw this.reason.value;
	}

	/** True with a `timeoutMs`; a signal alone says nothing about how long is left. */
	get timed(): boolean {
		return this.timeoutMs !== undefined;
	}

	/** Whether work of `ms` milliseconds, begun at `since`, ends before the time is up. */
	fits(since: number, ms: number): boolean {
		return since + ms <= this.deadline;
	}

	/** Stops now, as if the time were up, when that work does not fit. */
	expect(since: number, ms: number): void {
		if (!this.fits(since, ms)) {
			this.reason ??= { value: timeoutError() };
		}
		this.check();
	}

	/** Rethrows the reason if the budget has tripped (also when the throw was swallowed). */
	throwIfTripped(): void {
		if (this.reason) {
			throw this.reason.value;
		}
	}

	/**
	 * Runs `load` with the clock stopped. The canvas backend and the modules a
	 * conversion imports load once per process, and on a busy machine that alone
	 * can outlast a limit meant for the file.
	 */
	async untimed<T>(load: () => Promise<T>): Promise<T> {
		const start = performance.now();
		try {
			return await load();
		} finally {
			this.deadline += performance.now() - start;
		}
	}

	get tripped(): boolean {
		return this.reason !== null;
	}

	/** Options for a nested conversion that must share this budget. */
	remaining(): BudgetOptions {
		return {
			signal: this.signal,
			timeoutMs: this.timeoutMs === undefined ? undefined : Math.max(0, this.deadline - performance.now()),
		};
	}
}

function timeoutError(): unknown {
	return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
}

/** Internal option key carrying the shared budget into nested entry points. */
export const BUDGET = Symbol('emf-converter.budget');

/**
 * The budget of a call: the one an outer call already made (nested
 * conversions), else a new one when `options` ask for a limit, else `null`.
 */
export function budgetFor(options: (BudgetOptions & { [BUDGET]?: Budget }) | undefined): Budget | null {
	if (!options) {
		return null;
	}
	if (options[BUDGET]) {
		return options[BUDGET];
	}
	if (options.signal === undefined && options.timeoutMs === undefined) {
		return null;
	}
	return new Budget(options);
}

/** Awaits a one-time load that must not use up the conversion's `timeoutMs`. */
export function untimed<T>(budget: Budget | null | undefined, load: () => Promise<T>): Promise<T> {
	return budget ? budget.untimed(load) : load();
}

let active: Budget | null = null;

/** True while a conversion with a time limit or signal is running. */
export function hasBudget(): boolean {
	return active !== null;
}

/** Stops the work if the running conversion's budget is spent; free without one. */
export function checkBudget(): void {
	if (active) {
		active.check();
	}
}

let pauseRequested = false;

/** Pixels handed out since the last pause that {@link countPixels} asks for one at. */
const PAUSE_PIXELS = 64 * 1024 * 1024;
let pixelsSincePause = 0;

/**
 * Counts pixel buffers replay takes for a moment (scratch canvases, read
 * backs). A canvas backend frees them only when the event loop turns, so a
 * long uninterrupted run would keep every one of them.
 */
export function countPixels(pixels: number): void {
	pixelsSincePause += pixels;
	if (pixelsSincePause > PAUSE_PIXELS) {
		pauseRequested = true;
	}
}

/**
 * Asks the running record loop to stop before its next record, so that the
 * caller of {@link runSliced} can do asynchronous work (its `onPause`) that
 * frees what replay has piled up. Needs no budget.
 */
export function requestPause(): void {
	pauseRequested = true;
}

/** True when the record loop should hand the thread back to the event loop, or to `onPause`, now. */
export function yieldDue(): boolean {
	if (pauseRequested) {
		return true;
	}
	return active !== null && active.yields && performance.now() - active.sliceStart > SLICE_MS;
}

/** Drawings that already reported a record left out. */
const reported = new WeakSet<object>();

/**
 * For the `catch` around one record of the drawing `target`: when the record
 * asked for more memory or work than there is (a `RangeError`), it is left
 * out, with one warning for each drawing, and the next record is played.
 * Any other error, and a spent budget, is thrown on.
 */
export function leaveOutRecord(target: object, error: unknown): void {
	checkBudget();
	if (!(error instanceof RangeError)) {
		throw error;
	}
	if (!reported.has(target)) {
		reported.add(target);
		console.warn(`[emf-converter] A record that takes too much memory or work is left out: ${error.message}`);
	}
}

/** {@link checkBudget} on every 4096th round `i` of a long loop. */
export function checkBudgetAt(i: number): void {
	if ((i & 4095) === 0) {
		checkBudget();
	}
}

/** Runs one synchronous slice of work with `budget` as the running conversion's. */
function runSlice<T>(budget: Budget, work: () => T): T {
	const outer = active;
	active = budget;
	budget.sliceStart = performance.now();
	try {
		budget.check();
		const result = work();
		budget.throwIfTripped();
		return result;
	} finally {
		active = outer;
	}
}

/** Runs a synchronous section under `budget` (or plainly without one). */
export function runSync<T>(budget: Budget | null, work: () => T): T {
	return budget ? runSlice(budget, work) : work();
}

/** Lets timers and other tasks run (macrotask, so an `AbortSignal.timeout` can fire). */
function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Drives a replay generator to its result. Without a signal the generator
 * yields only for a pause ({@link requestPause}, {@link countPixels}); with
 * one, each `yield` gives the event loop a turn, after which the signal
 * is re-read. `onPause` runs at a requested pause.
 */
export async function runSliced<T>(budget: Budget | null, generator: Generator<void, T>, onPause?: () => Promise<void>): Promise<T> {
	for (;;) {
		let step: IteratorResult<void, T>;
		let paused: boolean;
		try {
			step = runSync(budget, () => generator.next());
		} finally {
			paused = pauseRequested;
			pauseRequested = false;
			if (paused) {
				pixelsSincePause = 0;
			}
		}
		if (step.done) {
			if (paused) {
				// What replay has let go is freed before its result is read back and encoded.
				await yieldToEventLoop();
			}
			return step.value;
		}
		if (paused) {
			await onPause?.();
		}
		if (paused || budget?.yields) {
			await yieldToEventLoop();
		}
		budget?.check();
	}
}

/** Drives a replay generator to completion synchronously (yields ignored). */
export function runToEnd<T>(generator: Generator<void, T>): T {
	for (;;) {
		const step = generator.next();
		if (step.done) {
			return step.value;
		}
	}
}
