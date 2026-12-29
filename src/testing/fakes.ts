/**
 * Test doubles: a simulated Home Assistant (the pages it would return), a
 * browser showing them, a panel recording what is drawn on it, and a scripted
 * I2C bus. Nothing here needs hardware, Chromium or a network.
 * @packageDocumentation
 */
import { Buffer } from "node:buffer";
import type { Page } from "puppeteer-core";
import type { CapturedFrame } from "../browser/browserHa.ts";
import type { DashboardBrowser } from "../display/dashboardRenderer.ts";
import { extractArea } from "../display/frameBuffer.ts";
import type { DashboardView } from "../display/types.ts";
import { createMockBackend, type I2cBackend } from "../i2c/native.ts";
import type { WAVEFORM } from "../panel/it8951Types.ts";
import type { EinkPanel } from "../panel/panel.ts";
import type { Rectangle } from "../util/geometry.ts";

export const SCREEN_WIDTH = 400;
export const SCREEN_HEIGHT = 300;

/** A white frame, optionally with filled black rectangles `[x, y, width, height]`. */
export function frame(...inks: Array<[number, number, number, number]>): Buffer {
	const data = Buffer.alloc(SCREEN_WIDTH * SCREEN_HEIGHT, 255);
	for (const [x, y, w, h] of inks) {
		for (let row = y; row < y + h; row++) data.fill(0, row * SCREEN_WIDTH + x, row * SCREEN_WIDTH + x + w);
	}
	return data;
}

/** Waits for a condition, polling. @throws When it is still false after `timeoutMs`. */
export async function waitFor(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timeout waiting for: ${label}`);
		// biome-ignore lint/performance/noAwaitInLoops: polling
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/**
 * Simulated Home Assistant: each dashboard path returns the page (as the grayscale
 * screenshot Chromium would take) for the current state of the house.
 */
export class FakeHomeAssistant {
	private readonly dashboards = new Map<string, () => Buffer>();

	/** Declares a dashboard: `render` is called at every screenshot, so it may depend on mutable state. */
	public dashboard(path: string, render: () => Buffer): this {
		this.dashboards.set(path, render);
		return this;
	}

	/** The page of a dashboard. @throws For an unknown path (Home Assistant would answer 404). */
	public page(path: string): Buffer {
		const render = this.dashboards.get(path);
		if (!render) throw new Error(`404: no dashboard ${path}`);
		return Buffer.from(render());
	}
}

/** Browser showing the pages of a {@link FakeHomeAssistant}. Records what the renderer asks of it. */
export class FakeBrowser implements DashboardBrowser {
	public readonly log: string[] = [];
	public fullCaptures = 0;
	public zoneCaptures = 0;
	public pagesClosed = 0;
	/** Makes the next screenshots fail, as a hung or crashed tab would. */
	public failScreenshots = 0;
	/** Time a screenshot takes, in ms. */
	public screenshotDelayMs = 0;

	private path?: string;
	private opened = 0;

	public constructor(private readonly home: FakeHomeAssistant) {}

	/** Path of the dashboard the tab currently shows. */
	public get shownPath(): string | undefined {
		return this.path;
	}

	public async initPage(_viewport: unknown, view: DashboardView): Promise<Page> {
		this.log.push(`init ${view.path}`);
		this.path = view.path;
		return { id: ++this.opened } as unknown as Page;
	}

	public async navigatePage(_page: Page, view: DashboardView): Promise<void> {
		this.log.push(`navigate ${view.path}`);
		this.path = view.path;
	}

	public async waitForStableLayout(): Promise<void> {}

	public async screenshotPage(): Promise<CapturedFrame> {
		this.fullCaptures++;
		await this.maybeFail();
		return { data: this.home.page(this.requirePath()), width: SCREEN_WIDTH, height: SCREEN_HEIGHT };
	}

	public async screenshotZone(_page: Page, zone: Rectangle): Promise<Buffer> {
		this.zoneCaptures++;
		await this.maybeFail();
		return extractArea(this.home.page(this.requirePath()), SCREEN_WIDTH, SCREEN_HEIGHT, zone);
	}

	public async closePage(): Promise<void> {
		this.pagesClosed++;
	}

	public async close(): Promise<void> {
		this.log.push("close browser");
	}

	public closeBrowserSync(): void {
		this.log.push("kill browser");
	}

	public isPoisoned(): boolean {
		return false;
	}

	private requirePath(): string {
		if (this.path === undefined) throw new Error("no page open");
		return this.path;
	}

	private async maybeFail(): Promise<void> {
		if (this.screenshotDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.screenshotDelayMs));
		if (this.failScreenshots > 0) {
			this.failScreenshots--;
			throw new Error("screenshot: target closed");
		}
	}
}

/** One refresh received by the panel. */
export interface Paint {
	area: Rectangle;
	mode: WAVEFORM;
}

/** Panel that keeps the picture it is given, like the real one would show it. */
export class RecordingPanel implements EinkPanel {
	public readonly info = { width: SCREEN_WIDTH, height: SCREEN_HEIGHT, imbufferadr: 0, firmware: "fake", lut: "fake" };
	public readonly paints: Paint[] = [];
	/** What is on the screen: white at power-on. */
	public readonly screen = Buffer.alloc(SCREEN_WIDTH * SCREEN_HEIGHT, 255);
	/** Makes the next refreshes fail. */
	public failPaints = 0;
	public cleared = false;
	/** Number of erasures. */
	public wipes = 0;
	/** Number of controller resets. */
	public resets = 0;

	public async paint(area: Rectangle, pixels: Buffer, _packed: Buffer, mode: WAVEFORM): Promise<void> {
		if (this.failPaints > 0) {
			this.failPaints--;
			throw new Error("refresh fault");
		}
		this.paints.push({ area, mode });
		for (let row = 0; row < area.height; row++) {
			pixels.copy(this.screen, (area.top + row) * SCREEN_WIDTH + area.left, row * area.width, (row + 1) * area.width);
		}
	}

	public async wipe(): Promise<void> {
		this.wipes++;
		this.screen.fill(255);
	}

	public reset(): void {
		this.resets++;
	}

	public clearSync(): void {
		this.cleared = true;
		this.screen.fill(255);
	}

	/** Forgets the refreshes so far (the screen is kept). */
	public resetPaints(): void {
		this.paints.length = 0;
	}

	/** Tells whether the screen shows exactly `expected`. */
	public shows(expected: Buffer): boolean {
		return this.screen.equals(expected);
	}
}

/** Mock I2C backend whose pads and failures are driven by the test. */
export class ScriptedBackend implements I2cBackend {
	public calls: string[] = [];
	/** Touch masks returned by successive polls; the last one is repeated. */
	public masks: number[] = [0];
	/** Number of `mpr121Begin` calls that find no device. */
	public padsMissing = 0;
	/** Whether an AT42QT2120 answers; its channel masks come from `masks` too. */
	public at42Present = false;
	/** Number of `bme680Begin` calls that throw. */
	public sensorMissing = 0;
	/** Makes the bus fail (`open` throws). */
	public busBroken = false;
	/** Makes `mpr121Touched` return -1 (bus error). */
	public padErrors = false;
	public readings: Array<ReturnType<I2cBackend["bme680Step"]>> = [];
	/** Number of `bme680Step` calls that throw, before the readings are served. */
	public sensorErrors = 0;

	private readonly reference = createMockBackend();

	public open(): void {
		this.calls.push("open");
		if (this.busBroken) throw new Error("cannot open /dev/mem");
	}

	public close(): void {
		this.calls.push("close");
	}

	public mpr121Begin(): boolean {
		this.calls.push("mpr121Begin");
		if (this.padsMissing > 0) {
			this.padsMissing--;
			return false;
		}
		return true;
	}

	public mpr121Touched(): number {
		if (this.padErrors) return -1;
		return this.masks.length > 1 ? (this.masks.shift() as number) : this.masks[0];
	}

	public at42Begin(): boolean {
		this.calls.push("at42Begin");
		return this.at42Present;
	}

	public at42Touched(): number {
		return this.mpr121Touched();
	}

	public mpr121FilteredData(): number {
		return 0;
	}

	public mpr121BaselineData(): number {
		return 0;
	}

	public mpr121SetThresholds(): boolean {
		return true;
	}

	public bme680Begin(): void {
		this.calls.push("bme680Begin");
		if (this.sensorMissing > 0) {
			this.sensorMissing--;
			throw new Error("BME680 not found");
		}
	}

	public bme680Step(): ReturnType<I2cBackend["bme680Step"]> {
		if (this.sensorErrors > 0) {
			this.sensorErrors--;
			throw new Error("bme68x_get_data failed");
		}
		return this.readings.shift() ?? null;
	}

	public bme680End(): void {
		this.calls.push("bme680End");
	}

	/** A plausible reading, from the mock backend. */
	public sample(): NonNullable<ReturnType<I2cBackend["bme680Step"]>> {
		this.reference.bme680Begin({ address: 0x77, temperatureOffset: 0 });
		return this.reference.bme680Step() as NonNullable<ReturnType<I2cBackend["bme680Step"]>>;
	}
}
