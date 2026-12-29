/**
 * Typed access to the native I2C addon (`build/Release/i2c.node`, sources in
 * `drivers/i2c/`), and its in-memory stand-in for development without hardware.
 * @packageDocumentation
 */
import { createRequire } from "node:module";
import type { Bme680Reading } from "../sensors/bme680Reading.ts";

/** Settings handed to the native BME680/BSEC layer. */
export interface Bme680NativeOptions {
	/** I2C address of the sensor (0x76 or 0x77). */
	address: number;
	/** Self-heating compensation, in °C. */
	temperatureOffset: number;
	/** BSEC sensor configuration; BSEC defaults when absent. */
	configFile?: string;
	/** Where the BSEC state is loaded from and saved to; no persistence when absent. */
	stateFile?: string;
	/** Same as `configFile`, used when the sensor turns out to be a BME688. */
	configFile688?: string;
	/** Same as `stateFile`, used when the sensor turns out to be a BME688. */
	stateFile688?: string;
}

/**
 * Everything the addon offers. All calls are synchronous and must come from
 * the thread that called `open()`: the whole point of the addon is that the
 * devices share the I2C peripheral, which has no arbitration.
 */
export interface I2cBackend {
	/** Maps the peripherals and activates the bus. @throws When the bus is unavailable (not root...). */
	open(): void;
	/** Releases the bus. Call `bme680End()` first. */
	close(): void;

	/** Resets and configures the MPR121. @returns False when no MPR121 answers. */
	mpr121Begin(address: number, touchThreshold: number, releaseThreshold: number, autoconfig: boolean): boolean;
	/** @returns A 12-bit mask of the touched pads (bit n = pad n), -1 on bus error. */
	mpr121Touched(): number;
	/** @returns The 10-bit filtered capacitance of a pad, -1 on error. */
	mpr121FilteredData(channel: number): number;
	/** @returns The baseline of a pad, 10-bit scale, -1 on error. */
	mpr121BaselineData(channel: number): number;
	/** Sets the touch and release thresholds of every pad. @returns False on bus error. */
	mpr121SetThresholds(touch: number, release: number): boolean;

	/** Resets and configures the AT42QT2120. @returns False when no AT42QT2120 answers. */
	at42Begin(threshold: number): boolean;
	/** @returns A 12-bit mask of the touched channels (bit n = channel n), -1 on bus error. */
	at42Touched(): number;

	/** Initializes the sensor and BSEC. @throws When the sensor or BSEC cannot be initialized. */
	bme680Begin(options: Bme680NativeOptions): void;
	/**
	 * Advances the measurement state machine; cheap, call it every ~100 ms.
	 * @returns A new reading, or null when there is nothing new yet.
	 * @throws On a fatal sensor error: `bme680End()` must then be called before `bme680Begin()` again.
	 */
	bme680Step(): Bme680Reading | null;
	/** Saves the BSEC state and releases the sensor. Safe when the sensor is not open. */
	bme680End(): void;
}

/**
 * Loads the compiled addon.
 * @throws When it has not been built (`deno task build`).
 */
export function loadNativeBackend(): I2cBackend {
	const require = createRequire(import.meta.url);
	return require("../../build/Release/i2c.node") as I2cBackend;
}

/** Period of the BSEC cycle in LP mode, in ms: the mock produces a reading at that pace. */
const MOCK_CYCLE_MS = 3_000;

/**
 * Backend without hardware, for development on a PC (`"mock": true`).
 * No pad is ever touched; the sensor reports plausible, slowly varying values.
 */
export function createMockBackend(): I2cBackend {
	let nextReadingAt = 0;
	const startedAt = Date.now();

	return {
		open: () => {},
		close: () => {},
		mpr121Begin: () => true,
		mpr121Touched: () => 0,
		mpr121FilteredData: () => 0,
		mpr121BaselineData: () => 0,
		mpr121SetThresholds: () => true,
		at42Begin: () => true,
		at42Touched: () => 0,
		bme680Begin: () => {
			nextReadingAt = 0;
		},
		bme680Step: () => {
			const now = Date.now();
			if (now < nextReadingAt) return null;
			nextReadingAt = now + MOCK_CYCLE_MS;

			const wave = Math.sin((now - startedAt) / 60_000);
			return {
				timestampNs: (now - startedAt) * 1_000_000,
				iaq: 50 + 20 * wave,
				iaqAccuracy: 3,
				temperature: 21 + wave,
				humidity: 45 + 5 * wave,
				staticIaq: 50 + 20 * wave,
				co2Equivalent: 600 + 100 * wave,
				breathVocEquivalent: 0.7,
				gasPercentage: 80,
				compensatedGas: 150_000,
				rawPressure: 101_325,
				rawTemperature: 22 + wave,
				rawHumidity: 44 + 5 * wave,
				rawGas: 150_000,
				rawGasIndex: 0,
				stabStatus: 1,
				runInStatus: 1,
				bsecStatus: 0,
			};
		},
		bme680End: () => {},
	};
}
