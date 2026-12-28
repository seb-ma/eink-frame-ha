/**
 * Entry point: one process that owns the e-ink panel, the I2C bus and the HTTP API.
 *
 * Everything that talks to hardware lives here so that nothing else competes
 * for the I2C bus (the BCM283x controller has no arbitration):
 *
 * - {@link I2cService}       touch pads + BME680 sensor, one polling loop
 * - {@link DashboardRenderer} Home Assistant dashboard -> e-ink panel
 * - {@link startSensorServer} HTTP API exposing the latest sensor reading
 *
 * A touch pad shows the dashboard of the same rank in `dashboardPath`.
 * @packageDocumentation
 */
import { BrowserHa } from "./browser/browserHa.ts";
import { type AppConfig, loadConfig } from "./config.ts";
import { renderBanner } from "./display/banner.ts";
import { DashboardRenderer } from "./display/dashboardRenderer.ts";
import type { DashboardView } from "./display/types.ts";
import { I2cService } from "./i2c/i2cService.ts";
import { createMockBackend, type I2cBackend, loadNativeBackend } from "./i2c/native.ts";
import { createPanel } from "./panel/panel.ts";
import { startSensorServer } from "./sensors/sensorServer.ts";
import { detach } from "./util/async.ts";
import { startWatchdog } from "./util/watchdog.ts";

/** Chooses the I2C backend: the mock in mock mode, the addon otherwise (a missing addon degrades, not crashes). */
function chooseBackend(config: AppConfig): I2cBackend {
	if (config.mock) return createMockBackend();
	try {
		return loadNativeBackend();
	} catch (error) {
		console.error("i2c: native addon not loaded (run `deno task build`), using the mock:", (error as Error).message);
		return createMockBackend();
	}
}

/** Sleep that a wake-up call can cut short. */
class WakeableSleep {
	private wake: (() => void) | undefined;

	public sleep(ms: number): Promise<void> {
		return new Promise<void>((resolve) => {
			const timer = setTimeout(done, ms);
			function done(): void {
				clearTimeout(timer);
				resolve();
			}
			this.wake = done;
		});
	}

	public interrupt(): void {
		this.wake?.();
	}
}

const config = loadConfig();

const view = (path: string): DashboardView => ({
	path,
	label: config.dashboardNames[config.dashboardPaths.indexOf(path)],
	lang: config.lang || undefined,
	zoom: config.zoom,
	theme: config.theme || undefined,
});

const i2c = new I2cService({ backend: chooseBackend(config), touchPad: config.touchPad, bme680: config.bme680 });
const server = startSensorServer(config.serverPort, () => i2c.latestReading);

const panel = createPanel({ mock: config.mock, vcom: config.vcomEink });
const browser = new BrowserHa(config.homeAssistantUrl, config.homeAssistantToken);
const renderer = new DashboardRenderer({
	panel,
	browser,
	fullRefreshIntervalMs: config.fullRefreshIntervalSec * 1000,
	banner: (label) => renderBanner(label, panel.info.width, panel.info.height),
	// systemd restarts the application, which initializes the panel from scratch.
	onPanelDead: () => shutdown(1),
});

let currentPath = config.dashboardPaths[0];
let running = true;
const pause = new WakeableSleep();

i2c.onTouch((pad) => {
	const path = config.dashboardPaths[pad];
	if (path === undefined) {
		console.log(`pad ${pad}: no dashboard configured`);
		return;
	}
	console.log(`pad ${pad}: ${path}`);
	currentPath = path;
	detach(renderer.requestRender(view(path)), "render");
	pause.interrupt();
});

/** Synchronous on purpose: it runs from signal handlers. Blanks the screen before touching Chromium. */
function shutdown(code: number): never {
	running = false;
	renderer.requestStop();
	try {
		i2c.stop();
	} catch (error) {
		console.error("i2c stop failed:", (error as Error).message);
	}
	pause.interrupt();
	try {
		renderer.clearPanelSync();
	} finally {
		renderer.closeBrowserSync();
		detach(server.shutdown(), "http shutdown");
		Deno.exit(code);
	}
}

Deno.addSignalListener("SIGINT", () => shutdown(0));
Deno.addSignalListener("SIGTERM", () => shutdown(0));
globalThis.addEventListener("unhandledrejection", (event) => {
	event.preventDefault();
	console.error("unhandled rejection:", event.reason);
});

i2c.start();
startWatchdog();

while (running) {
	// biome-ignore lint/performance/noAwaitInLoops: one render at a time, then a pause
	await renderer.requestRender(view(currentPath)).catch((error) => console.error("render failed:", error));
	await pause.sleep(config.delayInSec * 1000);
}
