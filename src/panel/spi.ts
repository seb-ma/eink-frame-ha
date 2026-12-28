/**
 * SPI link to the IT8951 e-ink controller: native transport plus the READY
 * handshake, with a deadline.
 * @internal
 * @packageDocumentation
 */
import { createRequire } from "node:module";
import { sleepSync } from "../util/async.ts";
import { type Pin, PinValue } from "./board.ts";

const require = createRequire(import.meta.url);

/** Native functions exported by the compiled `spi.node` addon (`drivers/spi.cc`). */
type SpiDriver = {
	init: (cs: Pin, ready: Pin, reset: Pin) => boolean;
	writeWords: (data: Uint16Array) => void;
	writeBytes: (data: Uint8Array) => void;
	readWords: (data: Uint16Array, length: number) => Uint16Array;
	waitForValue: (ready: Pin, value: PinValue) => void;
	readPin: (pin: Pin) => PinValue;
	setPin: (pin: Pin, value: PinValue) => void;
	reset: (reset: Pin) => void;
};

/** The native SPI driver. */
const spiDriver = require("../../build/Release/spi.node") as SpiDriver;

/** GPIO pins wired to the controller: chip select, HRDY (ready) and reset. */
export type PinsConfig = { cs: Pin; ready: Pin; reset: Pin };

/** The controller never asserted READY within the deadline. */
export class SpiTimeoutError extends Error {}

/**
 * Deadline of one READY wait, in ms.
 *
 * spiDriver.waitForValue() polls HRDY in C++ with no deadline: a controller in
 * SLEEP, or one that just received RST, blocks the thread - and with it the
 * event loop, the timers and the signal handlers - for an unbounded time. That
 * is what made Ctrl+C print "it8951: reset" and then hang forever.
 */
const READY_TIMEOUT_MS = 10_000;

/**
 * Sends data to the IT8951 over SPI and reads its answers.
 *
 * Wraps the native driver with what it lacks: chip-select handling around every
 * transfer and a bounded wait for the READY line. It only exposes what the
 * controller class ({@link ../panel/it8951.ts}) needs.
 */
export class Spi {
	private readonly pinsConfig: PinsConfig;
	private readonly readyTimeoutMs: number;

	/**
	 * Creates an instance of Spi.
	 *
	 * This will initialize the c++ code, then set chip select pin high and trigger a controller reset.
	 * @param pinsConfig Pins used by the controller.
	 * @param readyTimeoutMs Deadline of a single READY wait.
	 */
	public constructor(pinsConfig: PinsConfig, readyTimeoutMs = READY_TIMEOUT_MS) {
		this.pinsConfig = pinsConfig;
		this.readyTimeoutMs = readyTimeoutMs;

		// The return value used to be ignored. When init() failed - spidev busy,
		// gpiochip not exported - every later readPin() returned 0, i.e. "busy",
		// and the first waitForReady() spun with no output at all.
		if (spiDriver.init(this.pinsConfig.cs, this.pinsConfig.ready, this.pinsConfig.reset) !== true) {
			throw new Error(
				`spi init failed (cs ${this.pinsConfig.cs}, ready ${this.pinsConfig.ready}, reset ${this.pinsConfig.reset}): ` +
					"check /dev/spidev0.0, the gpiochip permissions and any leftover deno process",
			);
		}

		this.setPin(this.pinsConfig.cs, PinValue.High);
		this.reset();
	}

	/**
	 * Reset the controller.
	 */
	public reset(): void {
		spiDriver.reset(this.pinsConfig.reset);
	}

	/**
	 * Write the words in `data` over the SPI interface.
	 *
	 * @param data Array of words to write.
	 */
	public writeWords(data: Uint16Array): void {
		this.setPin(this.pinsConfig.cs, PinValue.Low);
		try {
			this.waitForReady();
			spiDriver.writeWords(data);
		} finally {
			// CS high even on timeout: a low CS left across the next transfer
			// shifts every response by one bit.
			this.setPin(this.pinsConfig.cs, PinValue.High);
		}
	}

	/**
	 * Reads `length` number of words from the SPI interface.
	 *
	 * @param length Number of words to read.
	 */
	public readWords(length: number): Uint16Array {
		const data = new Uint16Array(length);
		this.setPin(this.pinsConfig.cs, PinValue.Low);
		try {
			this.waitForReady();
			return spiDriver.readWords(data, length);
		} finally {
			this.setPin(this.pinsConfig.cs, PinValue.High);
		}
	}

	/**
	 * Writes a sequence of bytes over the SPI interface.
	 *
	 * @param data Array of bytes to write.
	 */
	public writeBytes(data: Uint8Array): void {
		this.setPin(this.pinsConfig.cs, PinValue.Low);
		try {
			this.waitForReady();
			spiDriver.writeBytes(data);
		} finally {
			this.setPin(this.pinsConfig.cs, PinValue.High);
		}
	}

	/**
	 * Read pin `pin`.
	 *
	 * @param pin Hardware pin number to read
	 */
	public readPin(pin: Pin): PinValue {
		return spiDriver.readPin(pin);
	}

	/**
	 * Set pin `pin` to `value`.
	 *
	 * @param pin Hardware pin number to set
	 * @param value Value to set
	 */
	public setPin(pin: Pin, value: PinValue): void {
		spiDriver.setPin(pin, value);
	}

	/**
	 * Blocks until the SPI is ready for new messages, with a deadline.
	 *
	 * Same semantics as spiDriver.waitForValue(ready, High), but the poll runs
	 * here so a controller that never answers raises instead of freezing the
	 * process.
	 * @param timeoutMs Maximum wait.
	 */
	public waitForReady(timeoutMs = this.readyTimeoutMs): void {
		const startedAt = performance.now();

		while (true) {
			// HRDY is active high: High = ready, Low = busy.
			if (spiDriver.readPin(this.pinsConfig.ready) === PinValue.High) return;

			const elapsed = performance.now() - startedAt;
			if (elapsed >= timeoutMs) {
				throw new SpiTimeoutError(
					`ready (pin ${this.pinsConfig.ready}) still low after ${Math.round(elapsed)} ms: ` +
						"controller booting, refreshing, or wedged - check the HAT 5 V and any leftover deno process",
				);
			}
			// 1 ms: a healthy handshake is microseconds, so this costs one extra
			// tick per transfer at worst.
			sleepSync(1);
		}
	}
}
