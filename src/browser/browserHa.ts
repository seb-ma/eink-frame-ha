/**
 * Headless Chromium rendering the Home Assistant dashboard.
 *
 * Owns the browser process and its tabs: launching it on a clean profile,
 * authenticating against Home Assistant, sizing the viewport to the e-ink
 * panel, switching dashboards without reloading, and taking screenshots as raw
 * grayscale. Every call that can hang (and on a loaded Raspberry Pi, they all
 * can) is bounded by a deadline.
 * @packageDocumentation
 */
import type { Buffer } from "node:buffer";
import puppeteer, { type Browser, type Page, type Viewport } from "puppeteer-core";
import sharp from "sharp";
import type { DashboardView } from "../display/types.ts";
import { Budget, sleep, withDeadline } from "../util/async.ts";
import type { Rectangle } from "../util/geometry.ts";
import { releaseProfileSync } from "./chromiumProfile.ts";
import {
	describePage,
	dismissToast,
	HASS_LOCAL_STORAGE_DEFAULTS,
	type HassTokenPayload,
	headerHeightPx,
	headerPresent,
	languageApplied,
	layoutSignature,
	navigationSettled,
	requestLanguage,
	requestTheme,
	rootUpgraded,
	routeTo,
	setZoom,
} from "./hassFrontend.ts";
import {
	CHROMIUM_ARGS,
	CHROMIUM_EXECUTABLE,
	EVALUATE_MS,
	FRONTEND_TIMEOUT_MS,
	INIT_BUDGET_MS,
	POLL_INTERVAL_MS,
	PROFILE_DIR,
	PROTOCOL_TIMEOUT_MS,
	SETTLE_MS,
	STEP_GOTO_MS,
	STEP_HEADER_MS,
	STEP_LANGUAGE_MS,
	STEP_LAUNCH_MS,
	STEP_NAVIGATE_MS,
	STEP_PAGE_MS,
	STEP_ROOT_MS,
	STEP_THEME_MS,
} from "./settings.ts";

/** Errors that only mean "the SPA is navigating": the page is not settled yet, not broken. */
const DESTROYED_CONTEXT = /context was destroyed|Cannot find context|navigat/i;

// Prevent Sharp from caching native buffers on embedded devices. One thread per
// core: converting a full capture is three times faster than with a single one.
sharp.cache(false);
sharp.concurrency(4);

/** A frame captured from the page, as raw 8-bit grayscale. */
export interface CapturedFrame {
	data: Buffer;
	width: number;
	height: number;
}

/** Handles the lifecycle of the headless Chromium and its tabs. */
export class BrowserHa {
	private readonly homeAssistantUrl: string;
	private readonly token: string;
	private readonly chromiumExecutable: string;
	private browser?: Browser;
	/** An init left the CDP session in an unknown state: rebuilding the tab is not enough. */
	private poisoned = false;
	private header = 0;

	/**
	 * @param homeAssistantUrl Base URL of the Home Assistant instance.
	 * @param token Long-lived access token.
	 * @param chromiumExecutable Path to the Chromium binary.
	 */
	public constructor(homeAssistantUrl: string, token: string, chromiumExecutable = CHROMIUM_EXECUTABLE) {
		this.homeAssistantUrl = homeAssistantUrl;
		this.token = token;
		this.chromiumExecutable = chromiumExecutable;
	}

	/**
	 * Height of the Lovelace header of the current dashboard, in screenshot pixels.
	 * The header is cropped from every capture.
	 */
	public get headerHeight(): number {
		return this.header;
	}

	/**
	 * @returns True when the last init failed in a way that leaves the CDP
	 *          session untrustworthy, so the caller restarts the browser
	 *          instead of only the tab.
	 */
	public isPoisoned(): boolean {
		return this.poisoned;
	}

	// ------------------------------------------------------------------
	// Browser and tab lifecycle
	// ------------------------------------------------------------------

	private async ensureBrowser(): Promise<Browser> {
		if (this.browser?.connected) return this.browser;

		// Before the first launch, not only after a failure: a run stopped with
		// Ctrl+C leaves Chromium behind (the signal handler cannot wait for it), and
		// the next launch then dies with "The browser is already running for
		// <profile>". Releasing the profile is also the only check that survives a
		// kill -9 or an OOM kill of the driver.
		releaseProfileSync(PROFILE_DIR);
		await Deno.mkdir(PROFILE_DIR, { recursive: true });

		try {
			return await this.launchBrowser();
		} catch (error) {
			console.error("browser launch failed:", (error as Error).message, "- clearing locks and retrying once");
			releaseProfileSync(PROFILE_DIR);
			await sleep(2_000);
			return await this.launchBrowser();
		}
	}

	private async launchBrowser(): Promise<Browser> {
		const startedAt = Date.now();
		this.browser = await puppeteer.launch({
			headless: true,
			executablePath: this.chromiumExecutable,
			args: [...CHROMIUM_ARGS],
			// Measured at 141 s with a cold profile under swap. A launch that needs
			// more than this has already failed.
			timeout: STEP_LAUNCH_MS,
			protocolTimeout: PROTOCOL_TIMEOUT_MS,
			dumpio: Deno.env.get("EINK_DUMPIO") === "1",
			userDataDir: PROFILE_DIR,
		});
		this.poisoned = false;
		console.log("browser launched", Date.now() - startedAt, "ms", await this.browser.version());
		return this.browser;
	}

	/**
	 * Closes the browser and guarantees the process is gone.
	 *
	 * browser.close() waits for the CDP Browser.close ack, i.e. up to the protocol
	 * timeout (180 s) on a wedged Chromium: the wait is therefore bounded, and the
	 * profile is released afterwards.
	 * @param timeout Budget of the graceful close, in ms.
	 */
	public async close(timeout = 10_000): Promise<void> {
		const browser = this.browser;
		this.browser = undefined;
		this.poisoned = false;
		if (!browser) {
			releaseProfileSync(PROFILE_DIR);
			return;
		}

		const child = browser.process();
		await Promise.race([browser.close().catch(() => {}), sleep(timeout)]);
		if (child && child.exitCode === null) child.kill("SIGKILL");
		releaseProfileSync(PROFILE_DIR);
	}

	/**
	 * Kills the browser without awaiting anything, for the signal handler.
	 *
	 * At that point the event loop cannot be trusted: `await browser.close()` may
	 * never resolve, which is how the profile came to be locked in the first place.
	 */
	public closeBrowserSync(): void {
		this.browser = undefined;
		this.poisoned = false;
		releaseProfileSync(PROFILE_DIR);
	}

	/**
	 * Closes a single tab, keeping the browser alive.
	 *
	 * A failed cycle is a failed tab: relaunching Chromium costs ~13 s on this
	 * board, a new tab costs a couple of seconds.
	 * @param page Page to close, ignored when already closed.
	 * @param timeout Budget before giving up on the graceful close.
	 */
	public async closePage(page?: Page, timeout = 10_000): Promise<void> {
		if (!page || page.isClosed()) return;
		await Promise.race([page.close({ runBeforeUnload: false }).catch(() => {}), sleep(timeout)]);
	}

	// ------------------------------------------------------------------
	// Page initialization
	// ------------------------------------------------------------------

	/**
	 * Opens a new browser tab, injects the authentication token, configures the
	 * viewport and navigates to the requested dashboard.
	 *
	 * Every step is bounded, and all of them share one budget. A failed init
	 * closes its own tab: an orphaned tab keeps navigating for minutes and the next
	 * cycle then opens a second one.
	 * @param viewport Desired viewport size (the e-ink panel size).
	 * @param view Dashboard to open, and how to present it.
	 * @returns The newly created page.
	 */
	public async initPage(viewport: Viewport, view: DashboardView): Promise<Page> {
		const startedAt = Date.now();
		const elapsed = () => Date.now() - startedAt;
		const budget = new Budget(INIT_BUDGET_MS);

		// Stale value from a previous page would be reused if measuring fails.
		this.header = 0;

		const browser = await withDeadline(budget.slice(STEP_LAUNCH_MS), "browser", () => this.ensureBrowser());
		const page = await withDeadline(budget.slice(STEP_PAGE_MS), "newPage", () => browser.newPage());
		this.attachLogging(page, elapsed);

		try {
			await this.boot(page, viewport, budget, elapsed, view);
		} catch (error) {
			console.error("init page failed:", (error as Error).message);
			console.error("tab state:", await this.probe(page));
			this.poisoned = true;
			await withDeadline(STEP_PAGE_MS, "dropPage", () => page.close()).catch(() => {});
			throw error;
		}

		this.poisoned = false;
		console.log(`frontend: ready in ${elapsed()} ms (header ${this.header} px)`);
		return page;
	}

	/** The init sequence itself, separate so that {@link initPage} can close the tab on failure. */
	private async boot(
		page: Page,
		viewport: Viewport,
		budget: Budget,
		elapsed: () => number,
		view: DashboardView,
	): Promise<void> {
		// Inherited by every internal wait: 180 s here is what turned one stray
		// Puppeteer wait into a dead cycle.
		page.setDefaultTimeout(Math.min(FRONTEND_TIMEOUT_MS, 60_000));
		page.setDefaultNavigationTimeout(Math.min(FRONTEND_TIMEOUT_MS, STEP_GOTO_MS));

		await withDeadline(budget.slice(STEP_PAGE_MS), "setBypassServiceWorker", () => page.setBypassServiceWorker(true));

		const seeded = await this.seedAuthentication(page, budget);

		// Navigating straight to the target route avoids the two redirects Home
		// Assistant performs on "/": it restores the user's last dashboard
		// (/ → /dashboard-principal → /dashboard-principal/main), which costs two
		// full page loads and compiles a dashboard that is never displayed.
		const pageUrl = new URL(view.path, this.homeAssistantUrl).toString();

		const gotoBudget = budget.slice(STEP_GOTO_MS);
		const response = await withDeadline(gotoBudget, "goto", () =>
			page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: gotoBudget }),
		);
		if (!response?.ok()) {
			throw new Error(`${response?.status()} - ${pageUrl}`);
		}
		console.log(`frontend: html loaded in ${elapsed()} ms`);

		// Polled from Node with a timer rather than page.waitForSelector(): the
		// latter polls with 'raf', which never ticks while a renderer compiles the
		// dashboard, so the predicate was never evaluated and the wait consumed its
		// whole timeout.
		await this.waitUntil(page, rootUpgraded, undefined, "home-assistant root", budget.slice(STEP_ROOT_MS));
		console.log(`frontend: root upgraded in ${elapsed()} ms`);

		// Otherwise the seeding would run again on every later navigation.
		await this.bestEffort(budget.slice(STEP_PAGE_MS), "unseed localStorage", () =>
			page.removeScriptToEvaluateOnNewDocument(seeded),
		);

		if (view.lang) {
			try {
				await this.selectLanguage(page, view.lang, budget.slice(STEP_LANGUAGE_MS));
				console.log(`frontend: language "${view.lang}" applied in ${elapsed()} ms`);
			} catch (err) {
				// A language mismatch must never abort a render cycle.
				console.warn(`language "${view.lang}" not applied: ${(err as Error).message}`);
			}
		}

		if (view.theme) await this.applyTheme(page, view.theme, budget.slice(STEP_THEME_MS));

		await this.bestEffort(budget.slice(STEP_PAGE_MS), "dismiss toast", () => page.evaluate(dismissToast));

		// The caller's viewport object is copied, never mutated: mutating it would
		// add the header height again on every later init.
		const sized = await this.bestEffort(budget.slice(STEP_PAGE_MS), "viewport", () =>
			page.setViewport({ ...viewport }),
		);
		if (!sized) throw new Error("viewport: the page has no usable geometry, screenshots would be wrong");

		await this.bestEffort(budget.slice(STEP_PAGE_MS), "zoom", () => page.evaluate(setZoom, view.zoom ?? 1));

		// The header is needed before the final viewport is computed, and it only
		// exists once the Lovelace view is mounted. A panel without header (non
		// Lovelace dashboard) degrades to 0 instead of failing the cycle - and so
		// does a slow mount: waitForStableLayout() in the cycle is the real judge of
		// the rendered frame, this is only a measurement.
		try {
			this.header = await this.measureHeader(page, budget.slice(STEP_HEADER_MS));
		} catch (err) {
			console.warn(`header height unavailable: ${(err as Error).message}`);
			this.header = 0;
		}

		await this.bestEffort(budget.slice(STEP_PAGE_MS), "viewport+header", () =>
			page.setViewport({ ...viewport, height: viewport.height + this.header }),
		);

		// The URL already is the target route: this only waits for the router to
		// settle, so it must not be able to cost a full frontend timeout.
		try {
			await this.navigatePage(page, view, budget.slice(STEP_NAVIGATE_MS));
			console.log(`frontend: routed to ${view.path} in ${elapsed()} ms`);
		} catch (err) {
			console.warn(`routing to ${view.path} unconfirmed: ${(err as Error).message}`);
		}
	}

	/**
	 * Makes every document the tab loads start with the Home Assistant session and
	 * UI defaults already in localStorage, so no login screen ever shows up.
	 * @returns Identifier to hand to `removeScriptToEvaluateOnNewDocument()`.
	 */
	private async seedAuthentication(page: Page, budget: Budget): Promise<string> {
		const clientId = new URL("/", this.homeAssistantUrl).toString();
		const hassUrl = clientId.substring(0, clientId.length - 1);

		// biome-ignore-start lint/style/useNamingConvention: keys expected by Home Assistant localStorage
		const hassTokens: HassTokenPayload = {
			access_token: this.token,
			token_type: "Bearer",
			expires_in: 1800,
			hassUrl,
			clientId,
			expires: 9_999_999_999_999,
			refresh_token: "",
		};
		// biome-ignore-end lint/style/useNamingConvention: keys expected by Home Assistant localStorage

		const localStorageContent = { ...HASS_LOCAL_STORAGE_DEFAULTS, hassTokens: JSON.stringify(hassTokens) };

		const script = await withDeadline(budget.slice(STEP_PAGE_MS), "seed localStorage", () =>
			page.evaluateOnNewDocument((content) => {
				for (const [key, value] of Object.entries(content)) {
					localStorage.setItem(key, value);
				}
			}, localStorageContent),
		);
		return script.identifier;
	}

	/**
	 * Describes the tab, for the log line that accompanies an init failure.
	 * @returns A one-line JSON snapshot, or the reason it is unreachable.
	 */
	private async probe(page: Page): Promise<string> {
		try {
			return JSON.stringify(await withDeadline(EVALUATE_MS, "probe", () => page.evaluate(describePage)));
		} catch (error) {
			return `unreachable: ${(error as Error).message}`;
		}
	}

	/** Wires the diagnostic listeners the cycle log relies on. */
	private attachLogging(page: Page, elapsed: () => number): void {
		let loadEvents = 0;
		page
			.on("framenavigated", (frame) => {
				if (frame === page.mainFrame()) console.log("Frame navigated", elapsed(), "ms", frame.url());
			})
			// A real reload fires "load"; the history.replaceState of routeTo() does not.
			// Any increment after initPage() returned is the frontend reloading itself,
			// which is what breaks the readiness waits.
			.on("load", () => console.log(`page load #${++loadEvents}`, elapsed(), "ms"))
			.on("console", (message) => {
				const type: string = message.type();
				if (type === "error" || type === "warning") {
					console.log(`CONSOLE ${type.substring(0, 3).toUpperCase()} ${message.text()}`);
				}
			})
			.on("error", (err) => console.error("ERROR", err))
			.on("pageerror", (pageError) => {
				const error = pageError as Error;
				// HA registers its service worker on the document it is leaving; the
				// promise then rejects with InvalidStateError. Harmless.
				if (error.message.includes("ServiceWorker") || error.message.includes("InvalidStateError")) return;
				console.error("PAGE ERROR", error.message);
			})
			.on("requestfailed", (request) => {
				// Only document and script failures can break the boot; images and
				// trackers fail constantly and drown the signal.
				if (request.resourceType() === "document" || request.resourceType() === "script") {
					console.log(`REQUEST-FAILED ${request.failure()?.errorText} ${request.url()}`);
				}
			});
	}

	// ------------------------------------------------------------------
	// Waiting for the frontend
	// ------------------------------------------------------------------

	/**
	 * Runs one non-essential step: a failure or a stall is logged, never fatal.
	 * @param ms Budget for the step.
	 * @param label Used in the log.
	 * @param run Started only when the budget is not exhausted.
	 * @returns True when the step completed.
	 */
	private async bestEffort(ms: number, label: string, run: () => Promise<unknown>): Promise<boolean> {
		if (ms <= 0) {
			console.warn(`${label}: budget exhausted, skipped`);
			return false;
		}
		try {
			await withDeadline(ms, label, run);
			return true;
		} catch (error) {
			console.warn(`${label}: ${(error as Error).message}`);
			return false;
		}
	}

	/**
	 * Evaluates a predicate inside the page until it holds or the budget expires.
	 *
	 * Polling is driven from Node with a timer, which is immune to the frame
	 * starvation that makes Puppeteer's default 'raf' polling silently useless on a
	 * heavily loaded renderer. Each evaluation is bounded too: `page.evaluate()` has
	 * no timeout, so a wedged renderer would hang the poll loop itself.
	 * @param page Puppeteer page.
	 * @param predicate Function evaluated in the page; must be self-contained.
	 * @param arg Argument serialised into the page, undefined when unused.
	 * @param what Human-readable description used in the error message.
	 * @param timeout Budget in ms.
	 */
	private async waitUntil<T>(
		page: Page,
		predicate: (arg: T) => boolean | Promise<boolean>,
		arg: T,
		what: string,
		timeout = FRONTEND_TIMEOUT_MS,
	): Promise<void> {
		const deadlineAt = Date.now() + Math.max(1_000, timeout);
		let lastError: string | undefined;

		while (Date.now() < deadlineAt) {
			const slice = Math.min(EVALUATE_MS, Math.max(1_000, deadlineAt - Date.now()));
			try {
				if (
					// biome-ignore lint/performance/noAwaitInLoops: polling
					await withDeadline(slice, `${what} (evaluate)`, () =>
						page.evaluate(predicate as (arg: unknown) => boolean, arg as unknown),
					)
				)
					return;
			} catch (error) {
				lastError = (error as Error).message;
				// The SPA navigating destroys the execution context: by definition the
				// page is not settled yet, keep polling. A deadline error does not match
				// and is rethrown, which is the point.
				if (!DESTROYED_CONTEXT.test(lastError)) throw error;
			}
			await sleep(POLL_INTERVAL_MS);
		}

		throw new Error(
			`${what}: not reached within ${timeout} ms (raise EINK_TIMEOUT_MS)` +
				(lastError ? ` - last error: ${lastError}` : ""),
		);
	}

	/**
	 * Applies a UI language through the frontend's public event.
	 *
	 * The private `_selectLanguage` method of <home-assistant> is internal API with
	 * no compatibility contract and can be missing even when the page is fully
	 * loaded. The public `hass-language-select` event is the supported entry point,
	 * and <html lang> is the observable that proves the change was applied.
	 * @param page Page already showing Home Assistant.
	 * @param lang Language code, e.g. "fr".
	 * @param timeout Budget for the whole step, in ms.
	 */
	private async selectLanguage(page: Page, lang: string, timeout = 60_000): Promise<void> {
		// The frontend writes <html lang> when the translations are applied, and it
		// registers its `hass-language-select` listener before that.
		await this.waitUntil(page, languageApplied, undefined, "frontend translations", Math.ceil(timeout / 2));

		await this.bestEffort(Math.min(STEP_PAGE_MS, Math.ceil(timeout / 4)), "language event", () =>
			page.evaluate(requestLanguage, lang),
		);

		await this.waitUntil(page, languageApplied, lang, `language "${lang}"`, Math.ceil(timeout / 2));
	}

	/**
	 * Applies a theme through the frontend's public `settheme` event.
	 * @param page Page showing Home Assistant.
	 * @param theme Theme name.
	 * @param timeout Budget for the step, in ms.
	 */
	private async applyTheme(page: Page, theme: string, timeout = STEP_THEME_MS): Promise<void> {
		const applied = await this.bestEffort(timeout, "theme", () => page.evaluate(requestTheme, { theme }));
		if (!applied) console.warn(`theme "${theme}" not applied`);
	}

	/**
	 * Waits until the dashboard stops moving: fonts loaded, then two layout
	 * samples `SETTLE_MS` apart identical.
	 *
	 * Call this before the first screenshot of a page, and after every navigation:
	 * that is exactly when the custom cards are still laying out.
	 * @param page Puppeteer page.
	 * @param timeout Budget in ms.
	 */
	public async waitForStableLayout(page: Page, timeout = FRONTEND_TIMEOUT_MS): Promise<void> {
		const startedAt = Date.now();

		// Web fonts change metrics after load: measuring before they land yields a
		// layout that is already obsolete. document.fonts.ready resolves to a
		// FontFaceSet, which Puppeteer cannot serialize back to Node: await it inside
		// the page and return a boolean.
		await withDeadline(STEP_PAGE_MS, "fonts", () => page.evaluate(() => document.fonts.ready.then(() => true)));

		const deadline = startedAt + timeout;
		let previous: string | undefined;

		while (Date.now() < deadline) {
			let sample: string;

			try {
				const slice = Math.min(EVALUATE_MS, Math.max(1_000, deadline - Date.now()));
				// biome-ignore lint/performance/noAwaitInLoops: polling
				sample = await withDeadline(slice, "layout sample", () => page.evaluate(layoutSignature));
			} catch {
				// "Execution context was destroyed" while the SPA navigates, or a
				// renderer too busy to answer: the page is by definition not stable.
				previous = undefined;
				await sleep(SETTLE_MS);
				continue;
			}

			if (sample !== "0:0" && sample === previous) return;

			previous = sample;
			await sleep(SETTLE_MS);
		}

		throw new Error(`stable dashboard layout: not reached within ${timeout} ms (layout ${previous})`);
	}

	/**
	 * Navigates to another dashboard through the Home Assistant frontend router,
	 * avoiding a full page reload.
	 *
	 * A route change does not re-run {@link initPage}, so the zoom, theme and
	 * language of the view are carried over here, or the new dashboard would be
	 * rendered at the wrong scale.
	 * @param page Page to navigate.
	 * @param view Target dashboard.
	 * @param timeout Budget in ms.
	 */
	public async navigatePage(page: Page, view: DashboardView, timeout = FRONTEND_TIMEOUT_MS): Promise<void> {
		const targetUrl = new URL(view.path, this.homeAssistantUrl).toString();

		const startedAt = Date.now();
		if (page.url() !== targetUrl) {
			await withDeadline(Math.min(STEP_PAGE_MS, timeout), "route change", () => page.evaluate(routeTo, view.path));
		}

		const routedAt = Date.now();
		await this.waitUntil(page, navigationSettled, undefined, `navigation to ${view.path}`, timeout);
		const settledAt = Date.now();

		if (view.zoom !== undefined) {
			await this.bestEffort(STEP_PAGE_MS, "zoom after navigation", () => page.evaluate(setZoom, view.zoom as number));
		}
		if (view.theme) await this.applyTheme(page, view.theme, STEP_THEME_MS);
		if (view.lang) {
			// Changing the language reloads the frontend, which would restart the whole
			// init: it is only worth doing when it is not already the active one.
			await this.bestEffort(STEP_LANGUAGE_MS, "language after navigation", () =>
				this.selectLanguage(page, view.lang as string, STEP_LANGUAGE_MS),
			);
		}
		console.log(
			`navigation: route ${routedAt - startedAt} ms, panel ${settledAt - routedAt} ms, settings ${Date.now() - settledAt} ms`,
		);
	}

	/**
	 * Waits for and returns the height of the Lovelace header, zoom included.
	 * @param page Puppeteer page.
	 * @param timeout Budget for the header to appear, in ms.
	 */
	private async measureHeader(page: Page, timeout = STEP_HEADER_MS): Promise<number> {
		await this.waitUntil(page, headerPresent, undefined, "Lovelace header", timeout);

		const height = await withDeadline(Math.min(EVALUATE_MS, timeout), "header height", () =>
			page.evaluate(headerHeightPx),
		);

		return Math.round(height ?? 0);
	}

	// ------------------------------------------------------------------
	// Screenshots
	// ------------------------------------------------------------------

	/**
	 * Captures the dashboard (the viewport below the Lovelace header) as raw
	 * 8-bit grayscale.
	 * @param page Puppeteer page.
	 * @returns The pixels and their dimensions.
	 */
	public async screenshotPage(page: Page): Promise<CapturedFrame> {
		const viewport = page.viewport();
		if (!viewport) throw new Error("screenshotPage: page has no viewport");

		// Validated before building the clip: an undefined or NaN dimension here
		// surfaced as Puppeteer's opaque "'width' in 'clip' must be positive" in the
		// middle of a cycle, hiding which of the two numbers was wrong.
		const width = Math.floor(Number(viewport.width));
		const rawHeader = Number(this.header);
		const headerY = Number.isFinite(rawHeader) && rawHeader > 0 ? Math.floor(rawHeader) : 0;
		const height = Math.floor(Number(viewport.height) - headerY);

		if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
			throw new Error(
				`screenshotPage: invalid capture geometry width=${width} height=${height} ` +
					`headerHeight=${rawHeader} viewport=${JSON.stringify(viewport)}`,
			);
		}

		const clip = { x: 0, y: headerY, width, height: Math.max(1, height) };

		let image: Uint8Array;
		try {
			// A lightly compressed PNG: it is decoded right away, its size does not matter.
			image = await page.screenshot({ type: "png", clip, omitBackground: true, optimizeForSpeed: true });
		} catch (error) {
			// Geometry is the only variable here: print it with the failure.
			console.error("screenshot failed", { clip, viewport, headerHeight: rawHeader });
			throw error;
		}

		const pipeline = sharp(image).gamma().greyscale().toColourspace("b-w").png({ colors: 16 });
		const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
		pipeline.destroy();

		return { data, width: info.width, height: info.height };
	}

	/**
	 * Captures a small region of the dashboard, fast.
	 * @param page Puppeteer page.
	 * @param zone Region in panel coordinates (the same frame as {@link screenshotPage}).
	 * @param timeout Budget in ms.
	 * @returns The region as raw 8-bit grayscale, `zone.width * zone.height` bytes.
	 */
	public async screenshotZone(page: Page, zone: Rectangle, timeout: number): Promise<Buffer> {
		// Zones live in panel coordinates: the full capture they were computed from
		// starts below the Lovelace header, a clipped capture starts at the top of
		// the viewport. Without this offset the clock was captured a header's height
		// too high - whole card, wrong place on the panel.
		const headerY = Math.max(0, Math.round(this.header));

		const png = await withDeadline(timeout, "fast clip", () =>
			page.screenshot({
				clip: { x: zone.left, y: zone.top + headerY, width: zone.width, height: zone.height },
				captureBeyondViewport: false,
				optimizeForSpeed: true,
				type: "png",
			}),
		);

		const { data } = await sharp(png).greyscale().raw().toBuffer({ resolveWithObject: true });
		return data;
	}
}
