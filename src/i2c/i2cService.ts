/**
 * The single owner of the I2C bus.
 *
 * Two devices live on the bus: the touch pad controller (MPR121 or AT42QT2120,
 * whichever answers, polled every tick) and the BME680 or BME688 air quality sensor (advanced every tick by a small state machine, see
 * `drivers/i2c/bme680_bsec.c`). They used to be driven by two programs, which
 * corrupted each other's transactions because the Raspberry Pi I2C peripheral has
 * no arbitration. Everything now goes through this class: one loop, one thread,
 * one sequence of transactions. The latest sensor reading is kept in memory and
 * served over HTTP, no temporary file is involved.
 *
 * Each device is opened lazily and re-opened after a failure, so a sensor that
 * is unplugged, or not yet powered at boot, never takes the display down.
 *
 * Trade-off: the loop runs on the main thread, next to the render cycle. A
 * long synchronous operation there (writing a full frame to the panel can take a
 * second or two) delays the ticks. Touch presses are still seen (the pads are
 * levels, not edges, and a press lasts longer than that) and BSEC tolerates a
 * late call with a warning. Moving this class to a Worker would remove even that.
 * @packageDocumentation
 */
import { dirname } from "node:path";
import type { Bme680Config, TouchPadConfig } from "../config.ts";
import type { Bme680Reading, TimedReading } from "../sensors/bme680Reading.ts";
import type { I2cBackend } from "./native.ts";
import { at42PadMask, PadEdgeDetector } from "./padEdges.ts";

/** Period of the loop, in ms. */
export const TICK_MS = 100;

/** Delay before a failed device is opened again, in ms. */
export const RETRY_DELAY_MS = 30_000;

/** Consecutive bus errors after which the touch pads are considered gone. */
const MAX_TOUCH_ERRORS = 10;

/**
 * Errors, without a reading in between, after which the sensor is restarted.
 * Restarting is costly: BSEC reports placeholder values (500 ppm of CO2) until
 * it has stabilized again, so an isolated failed transaction is just retried.
 */
export const MAX_SENSOR_ERRORS = 5;

/** Detection threshold of the AT42QT2120 when the configuration does not set one. */
export const DEFAULT_KEY_THRESHOLD = 10;

/** A device on the bus, as the loop sees it. */
interface I2cDevice {
	readonly name: string;
	/** Initializes the device. @throws When it does not answer. */
	open(): void;
	/** One iteration of the loop. @throws When the device failed: it is then closed and re-opened later. */
	poll(): void;
	/** Releases the device. Never throws. */
	close(): void;
}

/**
 * The touch pads. Which controller is on the bus depends on the board: it is
 * found out each time the device is opened.
 */
class TouchPadDevice implements I2cDevice {
	public name = "touch pads";
	private readonly edges = new PadEdgeDetector();
	private consecutiveErrors = 0;
	/** Mask of the touched pads, -1 on bus error. */
	private readPads: () => number = () => 0;

	public constructor(
		private readonly backend: I2cBackend,
		private readonly config: TouchPadConfig,
		private readonly onTouch: (pad: number) => void,
	) {}

	public open(): void {
		this.edges.reset();
		this.consecutiveErrors = 0;
		const { address, touchThreshold, releaseThreshold, keyThreshold = DEFAULT_KEY_THRESHOLD } = this.config;

		if (this.backend.mpr121Begin(address, touchThreshold, releaseThreshold, true)) {
			this.name = "touch pads (MPR121)";
			this.readPads = () => this.backend.mpr121Touched();
		} else if (this.backend.at42Begin(keyThreshold)) {
			this.name = "touch pads (AT42QT2120)";
			this.readPads = () => {
				const channels = this.backend.at42Touched();
				return channels < 0 ? channels : at42PadMask(channels);
			};
		} else {
			throw new Error(`no MPR121 at 0x${address.toString(16)} and no AT42QT2120 at 0x1c`);
		}
	}

	public poll(): void {
		const mask = this.readPads();

		if (mask < 0) {
			// A single failed transaction is noise; a run of them is a dead device.
			if (++this.consecutiveErrors >= MAX_TOUCH_ERRORS) throw new Error("repeated I2C errors");
			return;
		}
		this.consecutiveErrors = 0;

		for (const pad of this.edges.update(mask)) this.onTouch(pad);
	}

	public close(): void {}
}

/** The BME680 or BME688 sensor, with BSEC. */
class Bme680Device implements I2cDevice {
	public readonly name = "BME68x sensor";
	private consecutiveErrors = 0;

	public constructor(
		private readonly backend: I2cBackend,
		private readonly config: Bme680Config,
		private readonly onReading: (reading: Bme680Reading) => void,
	) {}

	public open(): void {
		this.consecutiveErrors = 0;
		this.createStateDirectory();
		this.backend.bme680Begin({
			address: this.config.address,
			temperatureOffset: this.config.temperatureOffset,
			configFile: this.config.configFile,
			stateFile: this.config.stateFile,
			configFile688: this.config.bme688ConfigFile,
			stateFile688: this.config.bme688StateFile,
		});
	}

	public poll(): void {
		let reading: Bme680Reading | null;
		try {
			reading = this.backend.bme680Step();
		} catch (error) {
			if (++this.consecutiveErrors >= MAX_SENSOR_ERRORS) throw error;
			console.warn(`i2c: ${this.name} error (${(error as Error).message}), trying again`);
			return;
		}
		// Only a reading proves the sensor works: most steps have nothing to do.
		if (!reading) return;
		this.consecutiveErrors = 0;
		this.onReading(reading);
	}

	public close(): void {
		this.backend.bme680End();
	}

	/** The addon writes the BSEC state there but does not create directories. */
	private createStateDirectory(): void {
		for (const stateFile of [this.config.stateFile, this.config.bme688StateFile]) {
			if (!stateFile) continue;
			try {
				Deno.mkdirSync(dirname(stateFile), { recursive: true });
			} catch (error) {
				console.warn("i2c: the BSEC state cannot be saved:", (error as Error).message);
			}
		}
	}
}

/** A device and its recovery state. */
interface Slot {
	device: I2cDevice;
	isOpen: boolean;
	/** `Date.now()` before which a closed device is not opened again. */
	retryAt: number;
}

/** Options of {@link I2cService}. */
export interface I2cServiceOptions {
	backend: I2cBackend;
	touchPad: TouchPadConfig;
	bme680: Bme680Config;
}

/**
 * Owns the I2C bus: polls the touch pads and runs the air quality sensor.
 */
export class I2cService {
	private readonly backend: I2cBackend;
	private readonly slots: Slot[] = [];
	private readonly touchListeners: Array<(pad: number) => void> = [];
	private latest?: TimedReading;
	private timer?: ReturnType<typeof setTimeout>;
	private busOpen = false;

	/** @param options Backend (native or mock) and settings of the two devices. */
	public constructor(options: I2cServiceOptions) {
		this.backend = options.backend;

		if (options.touchPad.enabled) {
			const device = new TouchPadDevice(this.backend, options.touchPad, (pad) => this.emitTouch(pad));
			this.slots.push({ device, isOpen: false, retryAt: 0 });
		}
		if (options.bme680.enabled) {
			const device = new Bme680Device(this.backend, options.bme680, (reading) => {
				this.latest = { reading, receivedAt: Date.now() };
			});
			this.slots.push({ device, isOpen: false, retryAt: 0 });
		}
	}

	/** Latest sensor reading, undefined until the first one (a few seconds after start). */
	public get latestReading(): TimedReading | undefined {
		return this.latest;
	}

	/**
	 * Registers a listener called each time a pad is pressed.
	 * @param listener Receives the pad number, 0 to 11.
	 */
	public onTouch(listener: (pad: number) => void): void {
		this.touchListeners.push(listener);
	}

	/**
	 * Opens the bus and starts the loop.
	 *
	 * Never throws: without a bus (not root, addon not built) the application
	 * still displays its dashboards, only the pads and the sensor are lost.
	 */
	public start(): void {
		if (this.slots.length === 0) {
			console.log("i2c: no device enabled");
			return;
		}

		try {
			this.backend.open();
			this.busOpen = true;
		} catch (error) {
			console.error("i2c: bus unavailable, touch pads and sensor disabled:", (error as Error).message);
			return;
		}

		this.tick();
	}

	/**
	 * Stops the loop, saves the BSEC state, releases the bus.
	 *
	 * Synchronous, like everything the shutdown path calls: it runs from a signal
	 * handler, where the event loop cannot be trusted.
	 */
	public stop(): void {
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = undefined;

		for (const slot of this.slots) this.closeSlot(slot);

		if (this.busOpen) {
			this.busOpen = false;
			this.backend.close();
		}
	}

	private emitTouch(pad: number): void {
		for (const listener of this.touchListeners) {
			try {
				listener(pad);
			} catch (error) {
				console.error("i2c: touch listener failed:", error);
			}
		}
	}

	/** One iteration: serve every device in turn, then schedule the next one. */
	private tick(): void {
		const now = Date.now();
		for (const slot of this.slots) this.serve(slot, now);
		this.timer = setTimeout(() => this.tick(), TICK_MS);
	}

	/** Opens, polls or recovers one device. A failure never reaches the other devices. */
	private serve(slot: Slot, now: number): void {
		const { device } = slot;

		if (!slot.isOpen) {
			if (now < slot.retryAt) return;
			try {
				device.open();
				slot.isOpen = true;
				console.log(`i2c: ${device.name} ready`);
			} catch (error) {
				slot.retryAt = now + RETRY_DELAY_MS;
				console.warn(
					`i2c: ${device.name} unavailable (${(error as Error).message}), retrying in ${RETRY_DELAY_MS / 1000} s`,
				);
				// A half-initialized device must not stay claimed.
				this.closeSlot(slot);
			}
			return;
		}

		try {
			device.poll();
		} catch (error) {
			console.warn(
				`i2c: ${device.name} failed (${(error as Error).message}), restarting it in ${RETRY_DELAY_MS / 1000} s`,
			);
			this.closeSlot(slot);
			slot.retryAt = now + RETRY_DELAY_MS;
		}
	}

	private closeSlot(slot: Slot): void {
		slot.isOpen = false;
		try {
			slot.device.close();
		} catch (error) {
			console.warn(`i2c: ${slot.device.name} close failed:`, (error as Error).message);
		}
	}
}
