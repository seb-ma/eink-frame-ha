/**
 * Coalesces bursts of dashboard requests (touch pad presses) into one.
 *
 * A user hunting for the right pad presses several in a row; navigating after
 * each would cost a page switch and a panel refresh apiece. A press is therefore
 * held for a short quiet period, and a newer press replaces it: only the last of a
 * burst is acted on. Presses are never queued.
 * @packageDocumentation
 */
import type { DashboardView } from "./types.ts";

/** Quiet period before a press turns into a navigation, in ms. */
export const PRESS_QUIET_MS = 300;

/** A press waiting for the burst to settle. */
export interface Press extends DashboardView {
	/** Monotonic id: work started for an older id is obsolete. */
	seq: number;
}

/** What happens to a press. */
export interface PressHandlers {
	/** A press was accepted, the quiet period starts: stop spending effort on what it supersedes. */
	onAccepted(): void;
	/** The quiet period ended without a newer press: act on this one. */
	onSettled(press: Press): void;
}

/** Holds the latest press until the burst is over. */
export class PressCoalescer {
	private pending?: Press;
	private lastAcceptedPath?: string;
	private seq = 0;
	private timer?: ReturnType<typeof setTimeout>;
	private settleSignal: Promise<void> = Promise.resolve();
	private releaseSettleSignal?: () => void;

	/**
	 * @param handlers What to do with presses.
	 * @param quietMs Quiet period before a press is acted on.
	 */
	public constructor(
		private readonly handlers: PressHandlers,
		private readonly quietMs = PRESS_QUIET_MS,
	) {}

	/**
	 * Resolves when no press is waiting: immediately when idle, otherwise when the
	 * pending one is acted on or superseded. A render cycle waits on it so it does
	 * not capture a page that is about to be left.
	 */
	public get settled(): Promise<void> {
		return this.settleSignal;
	}

	/** Tells whether `press` is still the latest one. */
	public isLatest(press: Press): boolean {
		return press.seq === this.seq;
	}

	/**
	 * Takes a request into account, or ignores it when it repeats the last one.
	 * @param view Dashboard asked for.
	 * @param shownPath Dashboard currently on screen: asking for it again is not a press.
	 */
	public submit(view: DashboardView, shownPath: string | undefined): void {
		// Compared with what was last asked for, not with what is still on screen:
		// going back while another dashboard loads is a press too.
		if (view.path === (this.lastAcceptedPath ?? shownPath)) return;

		this.lastAcceptedPath = view.path;
		// Single slot: this discards a press that has not been acted on yet.
		this.pending = { ...view, seq: ++this.seq };

		// Release any cycle waiting on the previous press: it has just been
		// superseded and will never be acted on, so waiting on it is a deadlock.
		this.releaseSettleSignal?.();
		this.settleSignal = new Promise<void>((resolve) => {
			this.releaseSettleSignal = resolve;
		});

		// Interrupt now, not after the quiet period: the cycle in flight must stop
		// spending waveforms on the page the user is leaving.
		this.handlers.onAccepted();

		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = setTimeout(() => this.flush(), this.quietMs);
	}

	/**
	 * Forgets the pending press. Presses repeating the last accepted path are
	 * accepted again afterwards.
	 */
	public cancel(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.pending = undefined;
		this.lastAcceptedPath = undefined;
		this.releaseSettleSignal?.();
		this.releaseSettleSignal = undefined;
	}

	/**
	 * Hands the settled press over.
	 *
	 * The slot is cleared before anything else happens, so a press arriving while
	 * it is being handled takes the slot instead of being appended behind it.
	 */
	private flush(): void {
		this.timer = undefined;

		const press = this.pending;
		this.pending = undefined;
		this.releaseSettleSignal?.();
		this.releaseSettleSignal = undefined;

		// Superseded between the timer firing and this line.
		if (!press || press.seq !== this.seq) return;

		this.handlers.onSettled(press);
	}
}
