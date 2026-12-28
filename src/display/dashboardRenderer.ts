/**
 * Keeps the e-ink panel in sync with a Home Assistant dashboard.
 *
 * The renderer owns the loop "capture the dashboard in a headless browser, find
 * what changed since the previous capture, refresh only those regions of the
 * panel". Pieces it delegates to:
 *
 * - `BrowserHa`        the Chromium tab showing the dashboard
 * - `frameAnalysis`    what changed, which waveform each change can use
 * - `zonePlanner`      grouping the changes into a few rectangles
 * - `waveform`         waveform choice and pixel packing
 * - `FastZones`        small zones (clock...) polled between two full captures
 * - `PressCoalescer`   dashboard switches requested by the touch pads
 * - `EinkPanel`        the panel itself
 *
 * Concurrency model, the part worth understanding before touching this file:
 *
 * - There is at most ONE cycle in flight (`drain()`), and ONE pending request
 *   (`request`): a request arriving meanwhile overwrites the pending one, nothing
 *   is queued.
 * - A press (dashboard switch) supersedes the cycle in flight. This is done with
 *   `generation`, a counter bumped whenever what is on screen becomes obsolete:
 *   every await point of a cycle compares it with the value it started with and
 *   gives up when they differ. No cancellation, only cheap polling of a number.
 * - Navigation to another dashboard runs outside the capture lane (a press must
 *   not wait for a 70 s screenshot) but is serialized with itself.
 * - Everything that can hang (page load, screenshot, panel refresh) has a
 *   deadline. A timeout leaves the tab in an unknown state, so it sets
 *   `needsReset` and the next cycle rebuilds the tab (or the whole browser after
 *   repeated failures) before doing anything else.
 * @packageDocumentation
 */
import assert from "node:assert/strict";
import type { Page } from "puppeteer-core";
import type { BrowserHa } from "../browser/browserHa.ts";
import { WAVEFORM } from "../panel/it8951Types.ts";
import type { EinkPanel } from "../panel/panel.ts";
import { detach, sleep, withTimeout } from "../util/async.ts";
import { Rectangle } from "../util/geometry.ts";
import type { Banner } from "./banner.ts";
import { FastZones } from "./fastZones.ts";
import {
	analyseFrame,
	bufferStats,
	countWhitened,
	type FrameDiff,
	fitsFourTones,
	type Grayscale,
} from "./frameAnalysis.ts";
import { extractArea, patchArea } from "./frameBuffer.ts";
import { type Press, PressCoalescer } from "./pressCoalescer.ts";
import type { DashboardView } from "./types.ts";
import { packingFor, packPixels, WaveformSelector } from "./waveform.ts";
import {
	ALIGN_X,
	FULL_SCREEN_RATIO,
	makeClassifier,
	padAndAlign,
	planZones,
	totalArea,
	type ZoneClassifier,
} from "./zonePlanner.ts";

/** Deadlines, in ms. */
const NAVIGATION_TIMEOUT_MS = 90_000;
const CAPTURE_TIMEOUT_MS = 150_000;
const CLIP_TIMEOUT_MS = 20_000;
const LAYOUT_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 15_000;

/**
 * Budget of one init, in ms.
 *
 * Deliberately larger than the browser's own budget (`INIT_BUDGET_MS`): the inner
 * deadline must fire first, with the name of the step that ran out, instead of
 * this one hiding it behind "init page: no answer".
 */
const INIT_TIMEOUT_MS = 300_000;

/** Cycles retried on the same request before it is dropped. */
const MAX_CYCLE_RETRIES = 3;

/**
 * Age after which Chromium is restarted at the next full capture, in ms
 * (`EINK_BROWSER_MAX_AGE_MS`, 0 disables it).
 *
 * A Home Assistant tab left open for a day grows until the 512 MB board swaps
 * itself to death: SSH, the panel and the sensor API all stop together.
 */
const BROWSER_MAX_AGE_MS = (() => {
	const raw = Number(Deno.env.get("EINK_BROWSER_MAX_AGE_MS"));
	return Number.isFinite(raw) && raw >= 0 && Deno.env.get("EINK_BROWSER_MAX_AGE_MS") !== undefined
		? raw
		: 12 * 3_600_000;
})();

/**
 * Delay after which a forced full refresh first erases the panel, in ms
 * (`EINK_PANEL_WIPE_MS`, 0 disables it).
 *
 * GC16 alone does not bring the background back to white: after some hours it
 * turns light gray, and only the INIT waveform restores it.
 */
const PANEL_WIPE_MS = (() => {
	const value = Deno.env.get("EINK_PANEL_WIPE_MS");
	const raw = Number(value);
	return value !== undefined && Number.isFinite(raw) && raw >= 0 ? raw : 3_600_000;
})();

/** A full-screen refresh is forced every this many captures, to wipe accumulated ghosting. */
const FULL_REFRESH_EVERY = 10;

/** Consecutive panel faults after which the controller is reset. */
export const FAULTS_BEFORE_RESET = 3;
/** Consecutive panel faults after which the panel is given up on. */
export const FAULTS_BEFORE_GIVING_UP = 6;

/**
 * What the renderer needs from the browser. {@link BrowserHa} is the real one;
 * tests plug a fake Home Assistant in its place.
 */
export type DashboardBrowser = Pick<
	BrowserHa,
	| "initPage"
	| "navigatePage"
	| "waitForStableLayout"
	| "screenshotPage"
	| "screenshotZone"
	| "closePage"
	| "close"
	| "closeBrowserSync"
	| "isPoisoned"
>;

/** Settings of a {@link DashboardRenderer}. */
export interface DashboardRendererOptions {
	/** The e-ink panel. */
	panel: EinkPanel;
	/** The browser showing the dashboard. */
	browser: DashboardBrowser;
	/** Delay between two full captures, in ms. Requests arriving earlier only poll the fast zones. */
	fullRefreshIntervalMs: number;
	/** Delay between two erasures of the panel, in ms, 0 to never erase. Defaults to `EINK_PANEL_WIPE_MS` or 1 h. */
	wipeIntervalMs?: number;
	/** Draws the banner shown while another dashboard loads. No banner when unset. */
	banner?: (label: string) => Promise<Banner>;
	/** Called when the panel still fails after a reset: restarting the process is what is left. */
	onPanelDead?: () => void;
}

/** A capture that went through the whole pipeline and is ready to be compared with the panel. */
interface Frame {
	data: Grayscale;
	width: number;
	height: number;
}

/**
 * Captures a Home Assistant dashboard, detects changed regions between
 * consecutive captures, and updates only those regions of the e-ink panel.
 */
export class DashboardRenderer {
	private readonly panel: EinkPanel;
	private readonly browser: DashboardBrowser;
	private readonly fullRefreshIntervalMs: number;
	private readonly wipeIntervalMs: number;
	private readonly banner?: (label: string) => Promise<Banner>;
	private readonly onPanelDead?: () => void;

	private readonly presses: PressCoalescer;
	private readonly fastZones = new FastZones();
	private readonly waveforms = new WaveformSelector();

	// --- Lifecycle ---------------------------------------------------------
	private stopping = false;
	/** Bumped whenever the content of the panel becomes obsolete: a cycle started for an older one stops. */
	private generation = 0;
	/** Bumped when the browser is replaced: an init of the old one must not be adopted. */
	private browserEra = 0;

	// --- Requests and cycles -----------------------------------------------
	/** Latest render request; the drain loop consumes it. */
	private request?: DashboardView;
	private currentCycle?: Promise<void>;
	/** Navigation of the pending press, run outside the capture lane. */
	private navigation: Promise<void> = Promise.resolve();
	/** Consecutive failed cycles on the same request. */
	private cycleFailures = 0;

	// --- Browser tab -------------------------------------------------------
	private page?: Page;
	/** Path of the dashboard shown by the tab. */
	private shownPath?: string;
	/**
	 * The init currently opening a tab, if any.
	 *
	 * Single slot, like the request: `withTimeout()` only stops the *caller* from
	 * waiting, so an abandoned init keeps navigating for minutes. Starting a second
	 * one meanwhile opened a second tab while the first was still loading the
	 * frontend, and both ended up thrown away.
	 */
	private initInFlight?: Promise<Page>;
	/** Consecutive init failures, to escalate from a new tab to a new browser. */
	private initFailures = 0;
	/** A timeout left the tab in an unknown state: rebuild it next cycle. */
	private needsReset = false;
	/** Consecutive tab rebuilds, to back off instead of spinning. */
	private recoveryCount = 0;
	/** When the current Chromium was started (or the renderer created), for the periodic restart. */
	private browserSince = Date.now();

	// --- What the panel shows ----------------------------------------------
	/** The last frame known to be on the panel; the next capture is diffed against it. */
	private baseline?: Grayscale;
	private frameWidth: number;
	private frameHeight: number;
	/** Cycles since the last reset, to schedule the periodic full refresh. */
	private cycleCount = 0;
	private firstRun = true;
	/** Timestamp before which no full capture is taken. */
	private nextFullAt = 0;
	/** Consecutive panel refreshes that never completed. */
	private panelFaults = 0;
	/** When the panel was last erased (or the renderer created). */
	private wipedAt = Date.now();
	/** Generation of the last dashboard zone put on the panel: a banner for it is too late. */
	private drawnGeneration = -1;
	/** Set by a press: its redraw must be quick, a due erasure waits for the next full refresh. */
	private deferWipe = false;
	/** Tail of the panel operations: the banner must not interleave with a cycle that is drawing. */
	private panelQueue: Promise<unknown> = Promise.resolve();

	/** @param options The panel, the browser and the pacing of full captures. */
	public constructor(options: DashboardRendererOptions) {
		this.panel = options.panel;
		this.browser = options.browser;
		this.fullRefreshIntervalMs = options.fullRefreshIntervalMs;
		this.wipeIntervalMs = options.wipeIntervalMs ?? PANEL_WIPE_MS;
		this.banner = options.banner;
		this.onPanelDead = options.onPanelDead;
		this.frameWidth = options.panel.info.width;
		this.frameHeight = options.panel.info.height;

		this.presses = new PressCoalescer({
			onAccepted: () => this.invalidate(),
			onSettled: (press) => this.onPressSettled(press),
		});
	}

	// =========================================================================
	// Public API
	// =========================================================================

	/**
	 * Asks for a dashboard to be shown and kept up to date.
	 *
	 * Called both for the periodic refresh (same dashboard as before) and when a
	 * pad asks for another one. Nothing is queued: the request replaces the pending
	 * one, and a request for another dashboard supersedes the cycle in flight.
	 * @param view Dashboard to show.
	 * @returns The drain promise: resolves when the loop has nothing left to do.
	 */
	public requestRender(view: DashboardView): Promise<void> {
		// Single slot: a request that lands while another is pending replaces it.
		this.request = view;

		if (!this.stopping) this.presses.submit(view, this.shownPath);

		return this.kick();
	}

	/** Stops starting new work. In-flight work notices at its next await point. */
	public requestStop(): void {
		this.stopping = true;
		this.generation++;
		this.browserEra++;
		this.request = undefined;
		this.presses.cancel();
	}

	/**
	 * Blanks the panel without awaiting anything, for the signal handler.
	 * Separate from the browser shutdown so the screen is blank before Chromium is touched.
	 */
	public clearPanelSync(): void {
		this.stopping = true;
		this.panel.clearSync();
	}

	/**
	 * Kills Chromium without awaiting anything, for the signal handler.
	 *
	 * Chromium outlives a Ctrl+C that goes through {@link clearPanelSync}: the
	 * event loop cannot be trusted and `browser.close()` never runs, so the profile
	 * stays locked and the next launch dies with "The browser is already running".
	 */
	public closeBrowserSync(): void {
		this.browser.closeBrowserSync();
	}

	// =========================================================================
	// Presses and navigation
	// =========================================================================

	/** A press survived its quiet period: switch to its dashboard. */
	private onPressSettled(press: Press): void {
		if (this.stopping) return;

		// Bump a second time: a cycle started during the quiet window read the
		// generation bumped by onAccepted() and would consider itself valid.
		this.invalidate();
		this.deferWipe = true;
		detach(this.showBanner(press), "banner");

		// Even back to the dashboard on screen: a navigation away from it may be running.
		this.startNavigation(press);

		this.request = { path: press.path, lang: press.lang, zoom: press.zoom, theme: press.theme };
		detach(this.kick(), "render");
	}

	/** Tells on the panel that the press was taken into account. The next full refresh covers it. */
	private async showBanner(press: Press): Promise<void> {
		if (!this.banner || !press.label) return;
		const generation = this.generation;
		try {
			const { area, pixels } = await this.banner(press.label);
			await this.onPanel(async () => {
				if (this.isObsolete(generation) || this.drawnGeneration === generation) return;
				await this.panel.paint(area, pixels, packPixels(pixels, packingFor(WAVEFORM.GC16)), WAVEFORM.GC16);
			});
		} catch (error) {
			console.warn("banner not shown:", (error as Error).message);
		}
	}

	/** Runs panel operations one at a time, in the order they were asked. */
	private onPanel<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.panelQueue.then(operation);
		this.panelQueue = result.catch(() => {});
		return result;
	}

	/**
	 * Navigates outside the capture lane, so a press does not wait for the
	 * screenshot in flight.
	 */
	private startNavigation(press: Press): void {
		this.navigation = this.navigation.then(async () => {
			// An older press that reached the slot late: the newer one wins.
			if (this.stopping || !this.presses.isLatest(press)) return;

			const page = this.page;
			// No page yet: init() opens the requested path directly.
			if (!page || press.path === this.shownPath) return;

			const startedAt = Date.now();
			try {
				await withTimeout(this.browser.navigatePage(page, press), NAVIGATION_TIMEOUT_MS, `navigate ${press.path}`);
				if (this.stopping) return;
				// Recorded even when superseded: it is what the tab shows now.
				if (this.page === page) this.shownPath = press.path;
				if (!this.presses.isLatest(press)) return;
				console.log(`pad: navigated ${press.path} in ${Date.now() - startedAt} ms`);
			} catch (error) {
				this.failNavigation(press, error as Error);
			}
		});
	}

	/** A navigation failed: where the tab ended up is unknown. */
	private failNavigation(press: Press, error: Error): void {
		this.shownPath = undefined;
		// A newer press navigates anyway.
		if (!this.presses.isLatest(press)) return;
		console.warn("pad: navigation failed:", error.message);
		this.needsReset = true;
	}

	/**
	 * Waits until no navigation is queued or running.
	 *
	 * Awaiting `this.navigation` directly is a trap: a cycle starts in the same
	 * tick as the press, i.e. before the chain is replaced.
	 */
	private async settleNavigations(): Promise<void> {
		for (;;) {
			const pending = this.navigation;
			// biome-ignore lint/performance/noAwaitInLoops: re-checks the chain after each link settles
			await pending.catch(() => {});
			if (pending === this.navigation) return;
		}
	}

	/** Drops everything the previous page made valid. */
	private invalidate(): void {
		this.generation++;
		this.nextFullAt = 0;
		this.baseline = undefined;
		this.firstRun = true;
		this.cycleCount = 0;
		this.fastZones.reset();
		this.waveforms.reset();
	}

	// =========================================================================
	// Cycle scheduling
	// =========================================================================

	/**
	 * Starts the drain loop if it is not already running.
	 * @returns The drain promise, whether it was just started or already running.
	 */
	private kick(): Promise<void> {
		this.currentCycle ??= this.drain().finally(() => {
			this.currentCycle = undefined;
			if (this.request !== undefined && !this.stopping) detach(this.kick(), "render");
		});
		return this.currentCycle;
	}

	/**
	 * Runs cycles back to back while a request is pending, but never stacks more
	 * than one capture: the slot holds the newest request only.
	 */
	private async drain(): Promise<void> {
		while (!this.stopping) {
			const request = this.request;
			this.request = undefined;
			if (!request) return;

			const generation = this.generation;
			try {
				// biome-ignore lint/performance/noAwaitInLoops: cycles never overlap, by design
				await this.cycle(request, generation);
				this.cycleFailures = 0;
			} catch (error) {
				if (this.stopping) return;
				this.cycleFailures++;
				console.error(`cycle failed (${this.cycleFailures}/${MAX_CYCLE_RETRIES}):`, (error as Error).message);
				this.needsReset = true;
				if (this.cycleFailures > MAX_CYCLE_RETRIES) {
					console.error("dropping the request after repeated failures");
					this.cycleFailures = 0;
					continue;
				}
				await sleep(1000 * this.cycleFailures);
				if (this.request === undefined) this.request = request;
			}
		}
	}

	/** True when this cycle must stop: the app is stopping, or the content it works for is obsolete. */
	private isObsolete(generation: number): boolean {
		return this.stopping || this.generation !== generation;
	}

	/**
	 * One cycle: recover if needed, then either poll the fast zones or do a full
	 * capture and refresh the panel.
	 * @param request Dashboard to show.
	 * @param generation Value of `generation` when the cycle was started.
	 */
	private async cycle(request: DashboardView, generation: number): Promise<void> {
		if (this.stopping) return;

		// A press still inside its burst: capturing now would be thrown away
		// 300 ms later, when its flush bumps the generation.
		await this.presses.settled;
		if (this.isObsolete(generation)) return;

		await this.settleNavigations();
		if (this.isObsolete(generation)) return;

		if (this.needsReset) {
			await this.recover(request);
			return;
		}

		// Between two full captures only the small zones are polled, with a clipped
		// capture: a full frame costs ~70 s on this board.
		if (this.page && Date.now() < this.nextFullAt) {
			await this.pollFastZones(generation);
			return;
		}

		if (this.page && BROWSER_MAX_AGE_MS > 0 && Date.now() - this.browserSince >= BROWSER_MAX_AGE_MS) {
			console.log(`recycling chromium after ${Math.round((Date.now() - this.browserSince) / 60_000)} min`);
			await this.resetBrowser(true).catch((error) => console.warn("recycle failed:", (error as Error).message));
			this.browserSince = Date.now();
			if (!this.stopping) this.request ??= request;
			return;
		}

		const cycleStart = Date.now();
		this.nextFullAt = cycleStart + this.fullRefreshIntervalMs;
		console.log("cycle start", new Date().toISOString());

		const page = await this.ensurePage(request, cycleStart);
		if (!page) return;

		const frame = await this.capture(page, request, generation, cycleStart);
		if (!frame) return;

		await this.refreshPanel(frame, generation, cycleStart);
	}

	// =========================================================================
	// Browser tab management
	// =========================================================================

	/**
	 * Rebuilds the tab after a failure, with a growing back-off, then puts the
	 * request back so the next cycle renders it.
	 */
	private async recover(request: DashboardView): Promise<void> {
		this.needsReset = false;
		this.recoveryCount++;
		const backoff = Math.min(10_000, 1000 * this.recoveryCount);
		console.warn(`recovering: rebuilding the tab in ${backoff} ms (attempt ${this.recoveryCount})`);
		await sleep(backoff);
		if (this.stopping) return;

		await this.resetBrowser().catch((error) => console.warn("reset failed:", (error as Error).message));
		if (this.stopping) return;

		// A press received meanwhile wins over the request that failed.
		this.request ??= request;
	}

	/**
	 * Drops the failed tab, or the browser behind it once a tab is clearly not
	 * what failed.
	 *
	 * Chromium launch costs ~13 s on this hardware and the browser is not what
	 * failed - the dashboard was - so the first recovery only recreates the tab.
	 * Two init failures in a row, or a tab whose CDP session died mid-init, is a
	 * different story: the tab was already replaced and the new one fails the same
	 * way, so the websocket itself is suspect.
	 */
	private async resetBrowser(forceRestart = false): Promise<void> {
		const page = this.page;
		this.page = undefined;
		this.shownPath = undefined;
		this.invalidate();

		const restart = forceRestart || this.initFailures >= 2 || this.browser.isPoisoned();
		this.initFailures = 0;

		if (restart) {
			console.warn("recovering: restarting chromium, the tab alone is not the problem");
			this.browserEra++;
			this.browserSince = Date.now();
			// The pending init belongs to the browser being killed: forget it, its own
			// settle handler will not adopt anything once the era has moved.
			this.initInFlight = undefined;
			await withTimeout(this.browser.close(), CLOSE_TIMEOUT_MS, "browser restart").catch((error) =>
				console.warn("browser restart failed:", (error as Error).message),
			);
			return;
		}

		await withTimeout(this.browser.closePage(page), CLOSE_TIMEOUT_MS, "close page").catch((error) =>
			console.warn("close page failed:", (error as Error).message),
		);
	}

	/**
	 * Makes sure there is a tab showing the requested dashboard, ready to be captured.
	 * @returns The page, or undefined when this cycle has nothing to capture (init still running).
	 */
	private async ensurePage(request: DashboardView, cycleStart: number): Promise<Page | undefined> {
		if (!this.page) {
			try {
				// Never two inits at once. Reusing the in-flight one is also how a retry
				// behaves sanely: it waits on progress already made instead of opening a
				// second tab that starts the 105 s frontend load from zero.
				const tracked = this.initInFlight ?? this.startInit(request);
				await withTimeout(tracked, INIT_TIMEOUT_MS, "init page");
			} catch (error) {
				this.initFailures++;
				throw error;
			}

			// The init is still running and will adopt its own tab when it arrives:
			// there is nothing on the panel to update yet.
			if (!this.page) {
				console.log("init still in flight, cycle yields");
				return undefined;
			}
		}

		// Bound locally: assertions on this.page do not narrow the field across
		// awaits, and the page may be replaced by resetBrowser().
		let page = this.page;
		assert(page);

		// Fallback for a request that arrived before any page existed.
		if (this.shownPath !== request.path) {
			await withTimeout(
				this.browser.navigatePage(page, request),
				NAVIGATION_TIMEOUT_MS,
				`fallback navigate ${request.path}`,
			);
			this.shownPath = request.path;
			this.baseline = undefined;
			this.firstRun = true;
			this.fastZones.reset();
			page = this.page;
			assert(page);
		}

		// A screenshot taken while the custom cards are still laying out is
		// half-rendered, and the next cycle then diffs the whole screen.
		if (this.firstRun) {
			try {
				await withTimeout(this.browser.waitForStableLayout(page), LAYOUT_TIMEOUT_MS, "layout");
				console.log("layout stable", Date.now() - cycleStart, "ms");
			} catch (error) {
				console.warn("stability wait skipped:", (error as Error).message);
			}
		}

		return page;
	}

	/**
	 * Starts an init and keeps ownership of it, whatever the caller does.
	 *
	 * The caller only ever waits with a deadline, so an init that outlives it has
	 * nobody left to take its page. The handlers below are that owner: the tab is
	 * adopted when it finally arrives, closed otherwise.
	 */
	private startInit(request: DashboardView): Promise<Page> {
		const era = this.browserEra;
		const { width, height } = this.panel.info;
		const tracked = this.browser.initPage({ width, height }, request);
		this.initInFlight = tracked;

		detach(
			tracked.then(
				(page) => this.adoptInit(tracked, era, page, request),
				(error) => this.failInit(tracked, error),
			),
			"init handler",
		);

		return tracked;
	}

	/** Takes over a page produced by an init, even one the cycle stopped waiting for. */
	private adoptInit(tracked: Promise<Page>, era: number, page: Page, request: DashboardView): void {
		if (this.initInFlight === tracked) this.initInFlight = undefined;

		// Stopping, already have a tab, or the browser it belongs to was replaced:
		// nobody wants this one, and leaving it open makes it navigate for nothing.
		if (this.stopping || this.page !== undefined || era !== this.browserEra) {
			detach(this.browser.closePage(page), "close page");
			return;
		}

		this.page = page;
		this.shownPath = request.path;
		this.initFailures = 0;
		console.log("tab adopted", new Date().toISOString());

		if (this.request !== undefined && !this.stopping) detach(this.kick(), "render");
	}

	/** Handles an init that failed. */
	private failInit(tracked: Promise<Page>, error: unknown): void {
		if (this.initInFlight === tracked) this.initInFlight = undefined;
		if (this.stopping) return;
		console.warn("init failed:", (error as Error).message);
		this.needsReset = true;
	}

	// =========================================================================
	// Capture
	// =========================================================================

	/**
	 * Takes the screenshot of the dashboard.
	 * @returns The frame, or undefined when it must be dropped (superseded, or failed: the cycle is then retried).
	 */
	private async capture(
		page: Page,
		request: DashboardView,
		generation: number,
		cycleStart: number,
	): Promise<Frame | undefined> {
		let captured: Frame;
		try {
			captured = await withTimeout(this.browser.screenshotPage(page), CAPTURE_TIMEOUT_MS, "screenshot");
		} catch (error) {
			// A navigation started mid-capture tears the CDP call. The page the user
			// asked for is wanted anyway: drain() reruns, no need to fail.
			if (this.isObsolete(generation)) return undefined;
			console.error("capture failed:", (error as Error).message);
			this.needsReset = true;
			this.request = request;
			return undefined;
		}

		// 70 s of capture for a frame nobody will see: drop it instead of diffing it
		// against the previous page and drawing the result.
		if (this.isObsolete(generation)) {
			console.log("screenshot dropped, dashboard switched during capture");
			return undefined;
		}

		this.frameWidth = captured.width;
		this.frameHeight = captured.height;
		console.log("screenshot done", Date.now() - cycleStart, "ms");
		return captured;
	}

	// =========================================================================
	// Panel refresh
	// =========================================================================

	/**
	 * Compares a capture with what the panel shows and refreshes the regions that
	 * differ.
	 * @param frame The new capture.
	 * @param generation Value of `generation` when the cycle was started.
	 * @param cycleStart Timestamp of the start of the cycle, for the log.
	 */
	private async refreshPanel(frame: Frame, generation: number, cycleStart: number): Promise<void> {
		const { data: screenshot, width, height } = frame;

		const forceFullRefresh = this.firstRun || this.cycleCount % FULL_REFRESH_EVERY === 0;
		this.cycleCount++;

		const diff = analyseFrame(screenshot, width, height, forceFullRefresh ? undefined : this.baseline);
		const classify = makeClassifier(diff);

		const planned = this.chooseZones(diff, classify, forceFullRefresh, cycleStart);

		if (planned.length === 0) {
			this.baseline = screenshot;
			this.fastZones.syncFromBaseline(this.baseline, width, height);
			this.recoveryCount = 0;
			console.log(`cycle end ${Date.now() - cycleStart} ms, no changes`);
			return;
		}

		const zones = this.fallBackToFullScreen(planned, width, height);

		if (this.stopping) {
			console.log("stopped before drawing");
			return;
		}

		// Only ahead of a forced full refresh: it redraws every pixel right after.
		if (forceFullRefresh && !this.deferWipe) await this.wipeIfDue(generation);

		const { drawn, drawnAll } = await this.drawZones(frame, zones, classify, generation, cycleStart);

		const complete = drawnAll && this.generation === generation;

		// The baseline moves only once every zone is on the panel.
		if (complete) {
			this.baseline = screenshot;
			this.deferWipe = false;
		}

		this.fastZones.select(drawn, width, height);
		// The crops must mirror the panel, i.e. the baseline - never a frame some zone
		// of which was not drawn.
		this.fastZones.syncFromBaseline(this.baseline, width, height);

		if (complete) this.recoveryCount = 0;

		console.log("cycle end", Date.now() - cycleStart, "ms");
	}

	/** Erases the panel when the last erasure is old enough. A failure is logged and retried later. */
	private async wipeIfDue(generation: number): Promise<void> {
		if (this.wipeIntervalMs <= 0 || Date.now() - this.wipedAt < this.wipeIntervalMs) return;
		// The frame is not going to be drawn: the panel would stay blank.
		if (this.isObsolete(generation)) return;

		// The panel no longer shows the baseline, whether the erase completes or not.
		this.baseline = undefined;
		try {
			await this.onPanel(() => this.panel.wipe());
			this.wipedAt = Date.now();
			console.log("panel wiped");
		} catch (error) {
			await this.panelFault(error as Error);
		}
	}

	/**
	 * Counts a failed refresh. A controller that keeps failing is reset, and the
	 * whole screen is then redrawn; if that does not help either, give up.
	 */
	private async panelFault(error: Error): Promise<void> {
		this.panelFaults++;
		console.error(`panel fault (${this.panelFaults}):`, error.message);
		if (this.panelFaults === FAULTS_BEFORE_RESET) {
			console.warn("resetting the panel controller");
			await this.onPanel(async () => this.panel.reset()).catch((failure) =>
				console.error("panel reset failed:", (failure as Error).message),
			);
			this.baseline = undefined;
			this.firstRun = true;
			this.fastZones.reset();
		} else if (this.panelFaults >= FAULTS_BEFORE_GIVING_UP) {
			this.onPanelDead?.();
		}
	}

	/**
	 * Replaces a fragmented plan with one full-screen refresh.
	 *
	 * N partial waveforms cost a fixed ~0.5 s each: past half the screen, a single
	 * GC16 over everything is faster.
	 */
	private fallBackToFullScreen(zones: Rectangle[], width: number, height: number): Rectangle[] {
		const screenPixels = width * height;
		const describe = (areas: Rectangle[]) =>
			`${areas.length} area(s), ${((100 * totalArea(areas)) / screenPixels).toFixed(1)}% of screen: ` +
			areas.map((area) => area.toString()).join(" ");

		if (width % ALIGN_X !== 0) {
			console.warn(
				`panel width ${width} is not a multiple of ${ALIGN_X}, last ${width % ALIGN_X} columns not addressable`,
			);
		}

		if (totalArea(zones) > screenPixels * FULL_SCREEN_RATIO) {
			console.log(`zones -> full screen (${describe(zones)})`);
			return [new Rectangle(0, 0, width, height)];
		}
		console.log(`zones -> partial (${describe(zones)})`);
		return zones;
	}

	/**
	 * Draws the zones one after the other, stopping as soon as the capture is obsolete.
	 * @returns The zones actually on the panel, and whether every planned zone made it.
	 */
	private async drawZones(
		frame: Frame,
		zones: Rectangle[],
		classify: ZoneClassifier,
		generation: number,
		cycleStart: number,
	): Promise<{ drawn: Rectangle[]; drawnAll: boolean }> {
		const { width, height } = frame;
		const drawn: Rectangle[] = [];
		let drawnAll = true;

		for (const planned of zones) {
			// The user pressed another pad (or we are stopping): every waveform spent from
			// here is a second of latency for a page already gone.
			if (this.isObsolete(generation)) {
				console.log("stopping or dashboard switched, remaining areas skipped");
				return { drawn, drawnAll: false };
			}

			const area = padAndAlign(planned, width, height);
			const pixels = this.extractDrawable(frame, area);
			if (!pixels) {
				drawnAll = false;
				continue;
			}

			// What the panel shows right now for this zone: the only way to know which
			// pixels this refresh turns from ink into paper.
			const previous =
				this.baseline !== undefined && this.baseline.length === frame.data.length
					? extractArea(this.baseline, width, height, area)
					: undefined;

			// biome-ignore lint/performance/noAwaitInLoops: e-ink display updates must be sequential
			const painted = await this.paintZone(area, pixels, previous, width * height, classify(area));
			if (!painted) {
				console.error("panel fault, remaining areas skipped");
				return { drawn, drawnAll: false };
			}
			drawn.push(area);
			this.drawnGeneration = generation;
			console.log("draw done", Date.now() - cycleStart, "ms");
		}

		return { drawn, drawnAll };
	}

	/** Pixels of a zone, or undefined when the zone cannot be sent to the panel as is. */
	private extractDrawable(frame: Frame, area: Rectangle): Grayscale | undefined {
		if (area.width <= 0 || area.height <= 0) return undefined;

		// Cheap invariant: a packed row must be a whole number of bytes, and the
		// byte stream must end on a word boundary for LD_IMG_END.
		if (area.left % ALIGN_X !== 0 || area.right % ALIGN_X !== 0) {
			console.error("area not word aligned, skipped", { x: area.left, w: area.width });
			return undefined;
		}

		const pixels = extractArea(frame.data, frame.width, frame.height, area);
		return pixels.length === 0 ? undefined : pixels;
	}

	/**
	 * Decides which regions to refresh.
	 * @param forceFullRefresh Refresh everything: first capture of a page, or periodic wipe of ghosting.
	 * @returns The regions, not yet padded nor aligned; empty when nothing changed.
	 */
	private chooseZones(
		diff: FrameDiff,
		classify: ZoneClassifier,
		forceFullRefresh: boolean,
		cycleStart: number,
	): Rectangle[] {
		if (forceFullRefresh) {
			this.firstRun = false;
			return [new Rectangle(0, 0, diff.width, diff.height)];
		}

		const zones = planZones(diff, classify);
		console.log("zones planned", Date.now() - cycleStart, "ms", "areas:", zones.length);
		return zones;
	}

	/**
	 * Picks the waveform for a zone and sends it to the panel.
	 * @param area Panel coordinates of the zone, already word aligned.
	 * @param pixels Raw 8-bit grayscale pixels of the zone.
	 * @param previous What the panel currently shows for this zone, if known.
	 * @param panelPixels Panel area in pixels.
	 * @param fitsDu4 Whether the zone's ink is faithfully renderable with four tones.
	 * @returns False when the panel did not accept the refresh.
	 */
	private async paintZone(
		area: Rectangle,
		pixels: Grayscale,
		previous: Grayscale | undefined,
		panelPixels: number,
		fitsDu4: boolean,
	): Promise<boolean> {
		const whitened = countWhitened(previous, pixels);
		const mode = this.waveforms.choose({ area, panelPixels, fitsDu4, whitened });

		// GC16/GL16 read 16 levels, DU4 only 4: the packing follows the mode, not a
		// guess made from the pixel values.
		const packed = packPixels(pixels, packingFor(mode));

		console.log("modif", { x: area.left, y: area.top, w: area.width, h: area.height }, WAVEFORM[mode], {
			fitsDu4,
			whitened,
		});

		const startedAt = Date.now();
		try {
			await this.onPanel(() => this.panel.paint(area, pixels, packed, mode));
		} catch (error) {
			await this.panelFault(error as Error);
			return false;
		}

		this.panelFaults = 0;
		console.log(`draw ${area} ${WAVEFORM[mode]} ${Date.now() - startedAt} ms`);
		return true;
	}

	// =========================================================================
	// Fast zones
	// =========================================================================

	/**
	 * Polls the small zones between two full captures, with a clipped capture.
	 *
	 * A full frame takes ~70 s here, so a clock would only be redrawn every couple
	 * of minutes. A 48x64 clip costs a fraction of that.
	 * @param generation Value of `generation` when the cycle was started: a press invalidates the zones.
	 */
	private async pollFastZones(generation: number): Promise<void> {
		const page = this.page;
		if (!page || this.stopping || this.fastZones.isEmpty) return;

		const panelPixels = this.frameWidth * this.frameHeight;

		for (const zone of [...this.fastZones.zones]) {
			// Zones of the old page: a press invalidates them all.
			if (this.isObsolete(generation)) return;

			// The full cycle just painted this zone: painting it again 300 ms later
			// flashes twice for one changed digit.
			if (this.fastZones.isThrottled(zone, Date.now())) continue;

			// biome-ignore lint/performance/noAwaitInLoops: one capture at a time, the renderer is the only user of the tab
			const crop = await this.clipZone(page, zone);
			if (!crop) return;

			// The page changed while the clip was in flight: the crop belongs to the old
			// dashboard and must not reach the panel.
			if (this.isObsolete(generation)) return;

			const verdict = this.fastZones.judge(zone, crop);
			if (verdict.kind !== "confirmed") continue;

			if (!(await this.paintFastZone(zone, crop, verdict.previous, panelPixels))) return;
		}
	}

	/**
	 * Paints a confirmed change of a fast zone and keeps the bookkeeping in step.
	 * @returns False when the panel refused: the caller stops polling for this tick.
	 */
	private async paintFastZone(
		zone: Rectangle,
		crop: Grayscale,
		previous: Grayscale | undefined,
		panelPixels: number,
	): Promise<boolean> {
		const { offTone, ink } = bufferStats(crop);

		if (!(await this.paintZone(zone, crop, previous, panelPixels, fitsFourTones(offTone, ink)))) {
			// The crop is not on the panel: forget it, or the next tick would compare
			// against a frame that was never drawn.
			this.fastZones.forget(zone);
			return false;
		}

		this.fastZones.markPainted(zone, crop, Date.now());

		// The baseline must describe the panel, including this fast paint, or the
		// next full cycle repaints the zone and counts its "whitened" pixels against
		// a frame that is no longer on screen.
		if (this.baseline) patchArea(this.baseline, this.frameWidth, this.frameHeight, zone, crop);
		return true;
	}

	/**
	 * Captures one fast zone.
	 * @returns The crop, or undefined when the tab is dead: polling is then disabled until the next full cycle.
	 */
	private async clipZone(page: Page, zone: Rectangle): Promise<Grayscale | undefined> {
		try {
			return await this.browser.screenshotZone(page, zone, CLIP_TIMEOUT_MS);
		} catch (error) {
			// A dead tab is handled by the next full cycle; polling it again would
			// just log the same failure every few seconds.
			console.warn("fast zone capture failed, polling disabled:", (error as Error).message);
			this.fastZones.reset();
			this.needsReset = true;
			return undefined;
		}
	}
}
