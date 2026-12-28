/**
 * Tuning of the Chromium instance and of the waits around it.
 *
 * The defaults are calibrated for a Raspberry Pi with a few hundred MB of RAM,
 * where the Home Assistant frontend takes tens of seconds to start. Most
 * budgets can be raised from the environment (see the `EINK_*` variables).
 * @packageDocumentation
 */

/** Chromium binary. */
export const CHROMIUM_EXECUTABLE = "/usr/bin/chromium";

/**
 * Chromium command-line flags used to reduce resource usage and disable
 * unnecessary browser features.
 */
export const CHROMIUM_ARGS = [
	"--autoplay-policy=user-gesture-required",
	"--disable-background-networking",
	"--disable-background-timer-throttling",
	"--disable-backgrounding-occluded-windows",
	"--disable-breakpad",
	"--disable-client-side-phishing-detection",
	"--disable-component-update",
	"--disable-default-apps",
	"--disable-dev-shm-usage",
	"--disable-domain-reliability",
	"--disable-extensions",
	"--disable-features=AudioServiceOutOfProcess",
	"--disable-hang-monitor",
	"--disable-ipc-flooding-protection",
	"--disable-notifications",
	"--disable-offer-store-unmasked-wallet-cards",
	"--disable-popup-blocking",
	"--disable-print-preview",
	"--disable-prompt-on-repost",
	"--disable-renderer-backgrounding",
	"--disable-setuid-sandbox",
	"--disable-speech-api",
	"--disable-sync",
	"--hide-scrollbars",
	"--ignore-gpu-blacklist",
	"--metrics-recording-only",
	"--mute-audio",
	"--no-default-browser-check",
	"--no-first-run",
	"--no-pings",
	"--no-sandbox",
	"--password-store=basic",
	"--use-mock-keychain",
	// One renderer instead of one per site: the dashboard is a single origin.
	"--renderer-process-limit=1",
	// Ceiling only, never an allocation: leaves V8 room to work, still bounded on a
	// 415 MB board. Compare with 128 and with no flag using EINK_DUMPIO=1.
	"--js-flags=--max-old-space-size=320",
	// Flags tried and removed, kept here so they are not tried again:
	// --no-zygote: without the zygote every renderer is a full fork, which costs RAM and startup time.
	// --use-gl=swiftshader: the GPU process already falls back to --use-gl=disabled / --disable-gpu-compositing, the flag only cost a process.
	// --js-flags=--max-old-space-size=128: the HA frontend plus its cards (apexcharts, vacuum map canvas)
	//   needs more; capped that low V8 collects almost continuously instead of drawing, which turned a 20 s load into 105 s.
] as const;

/**
 * Chromium profile, on real disk.
 *
 * Left to puppeteer it lands in /tmp, which is a 1 GB tmpfs on this board: the
 * Home Assistant bundle cache then competes with the panel for RAM, and it is
 * discarded on every launch, forcing a full re-download and recompile.
 */
export const PROFILE_DIR = Deno.env.get("EINK_CHROMIUM_PROFILE") ?? "/var/tmp/einkframe-chromium";

/**
 * Reads a positive integer from the environment, falling back on a default.
 * @param value Raw environment value, possibly undefined or invalid.
 * @param fallback Value used when `value` cannot be parsed.
 * @returns The parsed value, always > 0.
 */
function parseMillis(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : fallback;
}

/**
 * Wall-clock budget for a single frontend readiness wait (`EINK_TIMEOUT_MS`).
 *
 * A Raspberry Pi needs several times the budget of a desktop: the frontend
 * bundle is ~10 MB of JS and this dashboard pulls heavy custom cards
 * (xiaomi-vacuum-map canvas, apexcharts, card-mod), so a cold start measured in
 * seconds on a PC takes tens of seconds on a Pi. Raise it with
 * EINK_TIMEOUT_MS=600000 when calibration shows the default is short.
 */
export const FRONTEND_TIMEOUT_MS = parseMillis(Deno.env.get("EINK_TIMEOUT_MS"), 180_000);

/**
 * Total budget of one page initialization (`EINK_INIT_BUDGET_MS`).
 *
 * Separate from the per-step budgets on purpose: with each step allowed
 * FRONTEND_TIMEOUT_MS (180 s) and eight steps in the sequence, an init could not
 * possibly finish inside the time the renderer gives it.
 */
export const INIT_BUDGET_MS = parseMillis(Deno.env.get("EINK_INIT_BUDGET_MS"), 240_000);

/**
 * Budget of a single predicate evaluation inside the page (`EINK_EVALUATE_MS`).
 *
 * `page.evaluate()` has no timeout of its own: on a wedged renderer it never
 * answers, and every wait would sit on it.
 */
export const EVALUATE_MS = parseMillis(Deno.env.get("EINK_EVALUATE_MS"), 15_000);

/**
 * Delay between two predicate evaluations, in ms.
 *
 * Never rely on Puppeteer's default 'raf' polling: it only ticks when the
 * compositor produces frames, so a renderer that is busy laying out a dashboard
 * can go through the whole timeout without the predicate ever being evaluated.
 */
export const POLL_INTERVAL_MS = 250;

/**
 * How long two layout samples must stay identical before a screenshot is taken.
 *
 * Screenshotting a half-laid-out dashboard yields a half-rendered frame, and the
 * next cycle then sees a diff over the whole screen: two full panel refreshes for
 * a single render.
 */
export const SETTLE_MS = 750;

/** Per-step ceilings of an initialization; the shared budget still cuts them. */
export const STEP_LAUNCH_MS = 180_000;
export const STEP_PAGE_MS = 30_000;
export const STEP_GOTO_MS = 180_000;
export const STEP_ROOT_MS = 90_000;
export const STEP_LANGUAGE_MS = 45_000;
export const STEP_THEME_MS = 20_000;
export const STEP_HEADER_MS = 30_000;
export const STEP_NAVIGATE_MS = 45_000;

/** Deadline of the Chromium protocol calls, in ms. */
export const PROTOCOL_TIMEOUT_MS = 180_000;
