/**
 * Behaviour of the renderer against a simulated Home Assistant: what reaches the
 * panel, with which waveform, and how it reacts to presses and failures.
 */
import { assert, assertEquals } from "jsr:@std/assert@^1";
import { Buffer } from "node:buffer";
import { WAVEFORM } from "../panel/it8951Types.ts";
import {
	FakeBrowser,
	FakeHomeAssistant,
	frame,
	RecordingPanel,
	SCREEN_HEIGHT,
	SCREEN_WIDTH,
	waitFor,
} from "../testing/fakes.ts";
import { Rectangle } from "../util/geometry.ts";
import { DashboardRenderer } from "./dashboardRenderer.ts";

const HOME = { path: "/home" };
const OTHER = { path: "/other" };
const SCREEN_AREA = SCREEN_WIDTH * SCREEN_HEIGHT;

/** State of the simulated house, read by the dashboards at each screenshot. */
interface House {
	clock: number;
	lamp: boolean;
}

function setup(fullRefreshIntervalMs = 0, wipeIntervalMs?: number) {
	const house: House = { clock: 0, lamp: false };
	const home = new FakeHomeAssistant()
		.dashboard("/home", () =>
			frame(
				[20, 20, 40, 20],
				// The clock: its width follows the value, so every tick changes pixels.
				[300, 20, 20 + house.clock * 4, 20],
				...(house.lamp ? ([[100, 150, 30, 30]] as Array<[number, number, number, number]>) : []),
			),
		)
		.dashboard("/other", () => frame([0, 0, SCREEN_WIDTH, SCREEN_HEIGHT / 2 + 20]));
	const browser = new FakeBrowser(home);
	const panel = new RecordingPanel();
	const renderer = new DashboardRenderer({ panel, browser, fullRefreshIntervalMs, wipeIntervalMs });
	const shown = () => home.page(browser.shownPath ?? "/home");
	return { house, home, browser, panel, renderer, shown };
}

const covered = (paints: Array<{ area: { area: number } }>) => paints.reduce((sum, paint) => sum + paint.area.area, 0);

Deno.test("the first render draws the whole dashboard with GC16", async () => {
	const { renderer, panel, shown } = setup();
	await renderer.requestRender(HOME);

	assertEquals(panel.paints.length, 1);
	assertEquals(panel.paints[0].mode, WAVEFORM.GC16);
	assertEquals(panel.paints[0].area.area, SCREEN_AREA);
	assert(panel.shows(shown()));
});

Deno.test("a render with nothing new does not touch the panel", async () => {
	const { renderer, panel } = setup();
	await renderer.requestRender(HOME);
	panel.resetPaints();

	await renderer.requestRender(HOME);
	assertEquals(panel.paints.length, 0);
});

Deno.test("a small change refreshes only its zone, with the fast DU4 waveform when ink is added", async () => {
	const { renderer, panel, house, shown } = setup();
	await renderer.requestRender(HOME);
	panel.resetPaints();

	house.lamp = true; // a black square appears: ink only gets added
	await renderer.requestRender(HOME);

	assertEquals(panel.paints.length, 1);
	assertEquals(panel.paints[0].mode, WAVEFORM.DU4);
	assert(covered(panel.paints) < SCREEN_AREA / 10, "only a small zone is refreshed");
	assert(panel.paints[0].area.contains(new Rectangle(100, 150, 30, 30)), "the zone covers the new square");
	assert(panel.shows(shown()));
});

Deno.test("erasing ink uses GC16, the only waveform that clears the pixels first", async () => {
	const { renderer, panel, house, shown } = setup();
	house.lamp = true;
	await renderer.requestRender(HOME);
	panel.resetPaints();

	house.lamp = false;
	await renderer.requestRender(HOME);

	assertEquals(panel.paints.length, 1);
	assertEquals(panel.paints[0].mode, WAVEFORM.GC16);
	assert(covered(panel.paints) < SCREEN_AREA / 10, "the flash stays confined to the erased zone");
	assert(panel.shows(shown()));
});

Deno.test("changes spread over half the screen become one full-screen refresh", async () => {
	const { renderer, panel } = setup();
	await renderer.requestRender(HOME);
	panel.resetPaints();

	// A press brings /other, which differs from /home almost everywhere.
	renderer.requestRender(OTHER);
	await waitFor(() => panel.paints.length > 0, "refresh after the press");

	assertEquals(panel.paints.length, 1);
	assertEquals(panel.paints[0].mode, WAVEFORM.GC16);
	assertEquals(panel.paints[0].area.area, SCREEN_AREA);
});

Deno.test("a press navigates the tab and redraws the other dashboard from scratch", async () => {
	const { renderer, panel, browser, home } = setup();
	await renderer.requestRender(HOME);

	renderer.requestRender(OTHER);
	await waitFor(() => panel.shows(home.page("/other")), "screen shows /other");

	assertEquals(
		browser.log.filter((entry) => entry.startsWith("navigate")),
		["navigate /other"],
	);
});

Deno.test("a burst of presses only navigates to the last dashboard", async () => {
	const { renderer, panel, browser, home } = setup();
	home.dashboard("/third", () => frame([50, 50, 100, 100]));
	await renderer.requestRender(HOME);

	renderer.requestRender(OTHER);
	renderer.requestRender({ path: "/third" });
	await waitFor(() => panel.shows(home.page("/third")), "screen shows /third");

	assertEquals(
		browser.log.filter((entry) => entry.startsWith("navigate")),
		["navigate /third"],
	);
});

Deno.test("a press supersedes a capture still in flight: the stale frame never reaches the panel", async () => {
	const { renderer, panel, browser, home } = setup();
	browser.screenshotDelayMs = 300;
	const first = renderer.requestRender(HOME);
	await new Promise((resolve) => setTimeout(resolve, 100)); // the capture of /home is running

	renderer.requestRender(OTHER);
	await first;
	await waitFor(() => panel.shows(home.page("/other")), "screen shows /other");

	assert(
		panel.paints.every((paint) => paint.area.area === SCREEN_AREA),
		"full refreshes only",
	);
	assertEquals(panel.paints.length, 1, "/home was never drawn");
});

Deno.test("a failed screenshot rebuilds the tab and the dashboard still ends up on screen", async () => {
	const { renderer, panel, browser, shown } = setup();
	browser.failScreenshots = 1;

	renderer.requestRender(HOME);
	await waitFor(() => panel.shows(shown()) && panel.paints.length > 0, "recovery", 15_000);

	assert(browser.pagesClosed >= 1, "the broken tab was closed");
	assertEquals(browser.log.filter((entry) => entry.startsWith("init")).length, 2, "a new tab was opened");
});

Deno.test("a panel fault does not mark the frame as drawn: the next render redraws it", async () => {
	const { renderer, panel, shown } = setup();
	panel.failPaints = 1;
	await renderer.requestRender(HOME);
	assertEquals(panel.paints.length, 0);
	assert(!panel.shows(shown()), "the failed refresh left the screen untouched");

	await renderer.requestRender(HOME);
	assert(panel.shows(shown()));
});

Deno.test("between two full captures only the clock zone is polled, and a change is painted once confirmed", async () => {
	const { renderer, panel, browser, house, shown } = setup(1_500);
	await renderer.requestRender(HOME);
	await new Promise((resolve) => setTimeout(resolve, 1_600));

	// Second full capture: the clock changed, its small zone becomes a fast zone.
	house.clock = 1;
	await renderer.requestRender(HOME);
	assertEquals(browser.fullCaptures, 2);
	panel.resetPaints();

	// Within the interval: clipped captures only. The first sight is unconfirmed.
	house.clock = 2;
	await renderer.requestRender(HOME);
	assertEquals(panel.paints.length, 0, "a crop seen once is not painted: it may be mid-transition");
	await renderer.requestRender(HOME);

	assertEquals(panel.paints.length, 1);
	assertEquals(browser.fullCaptures, 2, "no full capture was needed");
	assert(browser.zoneCaptures >= 2);
	assert(panel.shows(shown()));
});

Deno.test("once due, the panel is erased and then fully redrawn", async () => {
	const { renderer, panel, shown } = setup(0, 1_000);
	await renderer.requestRender(HOME);
	assertEquals(panel.wipes, 0, "not due yet");

	await new Promise((resolve) => setTimeout(resolve, 1_100));
	// The next forced full refresh is within ten captures.
	// biome-ignore lint/performance/noAwaitInLoops: one render after the other
	for (let i = 0; i < 10; i++) await renderer.requestRender(HOME);

	assertEquals(panel.wipes, 1);
	assert(panel.shows(shown()));
});

Deno.test("after a stop nothing more is drawn", async () => {
	const { renderer, panel } = setup();
	renderer.requestStop();
	await renderer.requestRender(HOME);
	assertEquals(panel.paints.length, 0);
});

Deno.test("the synchronous shutdown blanks the panel and kills the browser", () => {
	const { renderer, panel, browser } = setup();
	renderer.clearPanelSync();
	renderer.closeBrowserSync();
	assert(panel.cleared);
	assertEquals(browser.log, ["kill browser"]);
});

Deno.test("a press shows a banner naming the dashboard, then the dashboard covers it", async () => {
	const { panel, browser, home } = setup();
	const labels: string[] = [];
	const area = new Rectangle(0, 0, 80, 16);
	const renderer = new DashboardRenderer({
		panel,
		browser,
		fullRefreshIntervalMs: 0,
		banner: async (label) => {
			labels.push(label);
			return { area, pixels: Buffer.alloc(area.area, 0) };
		},
	});
	await renderer.requestRender(HOME);
	assertEquals(labels, [], "no banner without a press");
	panel.resetPaints();
	browser.screenshotDelayMs = 100;

	renderer.requestRender({ ...OTHER, label: "Other" });
	await waitFor(() => panel.shows(home.page("/other")), "screen shows /other");

	assertEquals(labels, ["Other"]);
	assertEquals(
		panel.paints.map((paint) => paint.area.area),
		[area.area, SCREEN_AREA],
	);
});

Deno.test("a press does not wait for a due erasure, the next full refresh does it", async () => {
	const { renderer, panel, home } = setup(0, 1);
	await renderer.requestRender(HOME);
	await new Promise((resolve) => setTimeout(resolve, 10));

	renderer.requestRender(OTHER);
	await waitFor(() => panel.shows(home.page("/other")), "screen shows /other");
	assertEquals(panel.wipes, 0);

	// biome-ignore lint/performance/noAwaitInLoops: one render after the other
	for (let i = 0; i < 10; i++) await renderer.requestRender(OTHER);
	assertEquals(panel.wipes, 1);
});

Deno.test("going back while another dashboard loads ends on the first one", async () => {
	for (const delayMs of [50, 600]) {
		// biome-ignore-start lint/performance/noAwaitInLoops: one scenario after the other
		const { renderer, panel, browser, home } = setup(60_000);
		await renderer.requestRender(HOME);
		const navigate = browser.navigatePage.bind(browser);
		browser.navigatePage = async (page, view) => {
			await new Promise((resolve) => setTimeout(resolve, 500));
			await navigate(page, view);
		};

		renderer.requestRender(OTHER);
		// Within the quiet period of the press, then during the navigation.
		await new Promise((resolve) => setTimeout(resolve, delayMs));
		renderer.requestRender(HOME);
		await new Promise((resolve) => setTimeout(resolve, 1_500));

		assertEquals(browser.shownPath, "/home");
		assert(panel.shows(home.page("/home")), `screen shows /home (second press after ${delayMs} ms)`);
		renderer.requestStop();
		// biome-ignore-end lint/performance/noAwaitInLoops: one scenario after the other
	}
});

Deno.test("a press during the recovery of the tab is not lost", async () => {
	const { renderer, panel, browser, home } = setup();
	browser.failScreenshots = 1;
	renderer.requestRender(HOME);
	await new Promise((resolve) => setTimeout(resolve, 700)); // the capture failed: backing off before the rebuild

	renderer.requestRender(OTHER);
	await waitFor(() => panel.shows(home.page("/other")), "screen shows /other", 15_000);
});

Deno.test("a panel that keeps failing is reset, then given up on", async () => {
	const { panel, browser, shown } = setup();
	let dead = 0;
	const renderer = new DashboardRenderer({ panel, browser, fullRefreshIntervalMs: 0, onPanelDead: () => dead++ });

	panel.failPaints = 3;
	// biome-ignore lint/performance/noAwaitInLoops: one render after the other
	for (let i = 0; i < 3; i++) await renderer.requestRender(HOME);
	assertEquals(panel.resets, 1);
	await renderer.requestRender(HOME);
	assert(panel.shows(shown()), "the screen is redrawn after the reset");
	assertEquals(dead, 0);

	panel.failPaints = 6;
	// biome-ignore lint/performance/noAwaitInLoops: one render after the other
	for (let i = 0; i < 6; i++) await renderer.requestRender({ path: "/other" });
	await waitFor(() => dead > 0, "given up");
});

Deno.test("a banner ready after its dashboard is drawn is not painted over it", async () => {
	const { panel, browser, home } = setup();
	// Over a white part of /other, so that it would be seen.
	const area = new Rectangle(0, SCREEN_HEIGHT - 16, 80, 16);
	const renderer = new DashboardRenderer({
		panel,
		browser,
		fullRefreshIntervalMs: 0,
		banner: async () => {
			await new Promise((resolve) => setTimeout(resolve, 800));
			return { area, pixels: Buffer.alloc(area.area, 0) };
		},
	});
	await renderer.requestRender(HOME);

	renderer.requestRender({ ...OTHER, label: "Other" });
	await new Promise((resolve) => setTimeout(resolve, 1_500));

	assert(panel.shows(home.page("/other")));
});
