/**
 * Small timing helpers shared by the whole application.
 * @packageDocumentation
 */

/** Resolves after `ms` milliseconds. */
export const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Shared by every blocking sleep: waiting on it never completes, it only times out. */
const blockingCell = new Int32Array(new SharedArrayBuffer(4));

/**
 * Blocks the current thread for `ms` milliseconds, without needing the event
 * loop (which `setTimeout` does).
 *
 * Meant for code that must keep working while the event loop is blocked or
 * about to be torn down: signal handlers, the shutdown path, the SPI driver.
 * @param ms Milliseconds to block.
 */
export function sleepSync(ms: number): void {
	Atomics.wait(blockingCell, 0, 0, ms);
}

/**
 * Runs `run`, rejecting if it has not settled after `ms`.
 *
 * The operation is not cancelled: it is only stopped from holding the caller.
 * @param ms Budget in milliseconds; 0 or less rejects immediately, without starting `run`.
 * @param label Used in the error message.
 * @param run Started immediately.
 */
export function withDeadline<T>(ms: number, label: string, run: () => Promise<T>): Promise<T> {
	if (ms <= 0) return Promise.reject(new Error(`${label}: budget exhausted`));

	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${label}: no answer after ${ms} ms`)), ms);
		run().then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/**
 * Settles like `promise`, or rejects after `ms`.
 *
 * Same as {@link withDeadline} for an operation that is already running.
 * @param promise Operation to wait for.
 * @param ms Budget in milliseconds.
 * @param label Used in the error message.
 */
export const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
	withDeadline(ms, label, () => promise);

/**
 * Wall-clock budget shared by every step of one long operation.
 *
 * A live countdown rather than a fixed timeout per step: it is what stops step
 * four from starting when steps one to three already ate the whole allowance.
 */
export class Budget {
	private readonly deadlineAt: number;

	/** @param ms Total budget in milliseconds. */
	public constructor(ms: number) {
		this.deadlineAt = Date.now() + ms;
	}

	/** @returns Milliseconds left, never negative. */
	public left(): number {
		return Math.max(0, this.deadlineAt - Date.now());
	}

	/**
	 * @param cap Ceiling for this step.
	 * @returns The time this step may take, bounded by what is left.
	 */
	public slice(cap: number): number {
		return Math.min(cap, this.left());
	}
}

/**
 * Lets a promise run on its own: failures are logged instead of becoming unhandled rejections.
 * @param promise Work nobody waits for.
 * @param label What it is, for the log.
 */
export function detach(promise: Promise<unknown>, label: string): void {
	promise.catch((error) => console.error(`${label} failed:`, (error as Error).message));
}
