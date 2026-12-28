/**
 * The e-ink panel, as the renderer sees it: something that shows a rectangle of
 * pixels and can be blanked. The real implementation drives the IT8951
 * controller; the mock writes PNG files, for development on a PC.
 * @packageDocumentation
 */
import type { Buffer } from "node:buffer";
import sharp from "sharp";
import { withTimeout } from "../util/async.ts";
import type { Rectangle } from "../util/geometry.ts";
import { It8951 } from "./it8951.ts";
import { PIXEL_PACKING, type SystemInfo, WAVEFORM } from "./it8951Types.ts";

/** The panel did not accept a refresh: wedged controller, SPI error, refresh that never ends. */
export class PanelFaultError extends Error {}

/** Deadline of one refresh (the waveform itself lasts about a second), in ms. */
const REFRESH_TIMEOUT_MS = 30_000;

/** An e-ink panel. */
export interface EinkPanel {
	/** Resolution of the panel. */
	readonly info: SystemInfo;

	/**
	 * Shows a rectangle of pixels and waits for the refresh to complete.
	 * @param area Where to draw, in panel coordinates, word aligned.
	 * @param pixels The zone as raw 8-bit grayscale.
	 * @param packed The same pixels packed for `mode` (4 gray levels for DU4, 16 otherwise).
	 * @param mode Waveform to refresh with.
	 * @throws {PanelFaultError} When the refresh did not complete.
	 */
	paint(area: Rectangle, pixels: Buffer, packed: Buffer, mode: WAVEFORM): Promise<void>;

	/**
	 * Erases the panel back to a true white with the INIT waveform, and waits for it.
	 *
	 * The other waveforms let the background drift to light gray over hours. The
	 * screen is left blank: the caller redraws it.
	 * @throws {PanelFaultError} When the erase did not complete.
	 */
	wipe(): Promise<void>;

	/** Resets a controller that stopped answering. The next refresh must redraw everything. */
	reset(): void;

	/**
	 * Blanks the panel and puts the controller to sleep, entirely synchronously.
	 *
	 * Called from the signal handler, where the event loop cannot be trusted:
	 * nothing in this path awaits, and every SPI transfer is bounded by the
	 * driver's READY deadline, so it cannot hang the shutdown.
	 */
	clearSync(): void;
}

/** Panel backed by the IT8951 controller. */
class It8951Panel implements EinkPanel {
	public readonly info: SystemInfo;
	private readonly controller: It8951;

	public constructor(vcom: number) {
		this.controller = new It8951(vcom);
		this.info = this.controller.geometry;
	}

	public async paint(area: Rectangle, pixels: Buffer, packed: Buffer, mode: WAVEFORM): Promise<void> {
		if (Deno.env.get("EINK_DUMP_AREAS") === "1") {
			await sharp(pixels, { raw: { width: area.width, height: area.height, channels: 1 } })
				.png()
				.toFile(`/tmp/area-${area}.png`);
		}

		const bpp = mode === WAVEFORM.DU4 ? PIXEL_PACKING.BPP2 : PIXEL_PACKING.BPP4;

		try {
			this.controller.run();
			this.controller.writePixels(area, packed, bpp);
			this.controller.displayArea(area, mode);
		} catch (error) {
			throw new PanelFaultError(`write failed: ${(error as Error).message}`);
		}

		// The LUT wait must complete, not merely start: SLEEP issued before the
		// waveform ends disables the clocks mid-refresh and leaves the zone white,
		// right after it had been drawn.
		try {
			await withTimeout(this.controller.waitForDisplayReady(), REFRESH_TIMEOUT_MS, "panel refresh");
		} catch (error) {
			throw new PanelFaultError(`refresh fault: ${(error as Error).message}`);
		}

		// No sleep() here. SLEEP per paint forced a SYS_RUN + wake delay before every
		// following transfer, and a dropped command there wrote the previous frame's
		// buffer over the zone. The controller is put to sleep once, by clearSync().
	}

	public async wipe(): Promise<void> {
		try {
			this.controller.run();
			this.controller.clear();
			await withTimeout(this.controller.waitForDisplayReady(), REFRESH_TIMEOUT_MS, "panel wipe");
		} catch (error) {
			throw new PanelFaultError(`wipe fault: ${(error as Error).message}`);
		}
	}

	public reset(): void {
		this.controller.reinitialize();
		this.controller.run();
	}

	public clearSync(): void {
		this.controller.clearSync();
	}
}

/** Panel without hardware: every refreshed zone is written as a PNG file in /tmp. */
class MockPanel implements EinkPanel {
	public readonly info: SystemInfo = { width: 1872, height: 1404, imbufferadr: 0, firmware: "mock", lut: "mock" };
	private counter = 0;

	public async paint(area: Rectangle, pixels: Buffer, _packed: Buffer, mode: WAVEFORM): Promise<void> {
		await sharp(pixels, { raw: { width: area.width, height: area.height, channels: 1 } })
			.png({ colours: mode === WAVEFORM.DU4 ? 4 : 16 })
			.toFile(`/tmp/screenshot-${this.counter++}.png`);
	}

	public async wipe(): Promise<void> {}

	public reset(): void {}

	public clearSync(): void {}
}

/**
 * Creates the panel.
 * @param options `mock` for no hardware; `vcom` is the VCOM voltage of the real panel.
 */
export function createPanel(options: { mock: boolean; vcom: number }): EinkPanel {
	return options.mock ? new MockPanel() : new It8951Panel(options.vcom);
}
