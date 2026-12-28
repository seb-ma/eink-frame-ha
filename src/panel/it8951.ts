/**
 * Class to control IT8951. Implemented based on Waveshare [documentation]{@link https://www.waveshare.com/wiki/6inch_HD_e-Paper_HAT}, [specification]{@link https://www.waveshare.com/w/upload/c/c4/E-paper-mode-declaration.pdf} and [IT8951 datasheet]{@link https://www.waveshare.net/w/upload/1/18/IT8951_D_V0.2.4.3_20170728.pdf}.
 * @packageDocumentation
 */
import { Buffer } from "node:buffer";
import { TextDecoder } from "node:util";
import { sleepSync } from "../util/async.ts";
import { Rectangle } from "../util/geometry.ts";
import { ENDIANNESS, IMAGE_ROTATION, PIXEL_PACKING, SysReg, type SystemInfo, WAVEFORM } from "./it8951Types.ts";
import { type PinsConfig, Spi } from "./spi.ts";

/** biome-ignore-start lint/style/useLiteralEnumMembers: C inheritance */
/** biome-ignore-start lint/style/useNamingConvention: C inheritance */

/**
 * Preamble words for SPI communication
 *
 * @enum {number}
 */
enum SpiPreamble {
	/**
	 * Command preamble
	 */
	CMD = 0x60_00,
	/**
	 * Write preamble
	 */
	WRITE = 0x00_00,
	/**
	 * Read preamble
	 */
	READ = 0x10_00,
}

enum It8951Commands {
	/**
	 * System running command ( enable all clocks and go to active state )
	 */
	SYS_RUN = 0x00_01,
	/**
	 * Standby command ( gate off clocks and go to standby state )
	 */
	STANDBY = 0x00_02,
	/**
	 * Skeep command ( disable all clocks and go to sleep state)
	 */
	SLEEP = 0x00_03,
	/**
	 * Read register command
	 */
	REG_RD = 0x00_10,
	/**
	 * Write register command
	 */
	REG_WR = 0x00_11,
	/**
	 * Memory burst read trigger command.
	 *
	 * This command will trigger internal FIFO to read data from memory.
	 */
	MEM_BST_RD_T = 0x00_12,
	/**
	 * Memory burst read start command.
	 *
	 * This is only a data read command. It will read data from internal FIFO. So, this command should be issued after MEM_BST_RD_T command.
	 */
	MEM_BST_RD_S = 0x00_13,
	/**
	 * Memory burst read write command
	 */
	MEM_BST_WR = 0x00_14,
	/**
	 * End memory burst cycle
	 */
	MEM_BST_END = 0x00_15,
	/**
	 * Load full image command. Data that follows must be equal to full display size.
	 */
	LD_IMG = 0x00_20,
	/**
	 * Load partial image area command. Data that follows must equal size specified in the argument parameters.
	 */
	LD_IMG_AREA = 0x00_21,
	/**
	 * End load image.
	 */
	LD_IMG_END = 0x00_22,
}

/**
 * User defined commands. These might be specific to waveshare firmware.
 *
 * @enum {number}
 */
enum UsdefI80Cmd {
	/**
	 * Display loaded image area.
	 */
	DPY_AREA = 0x00_34,
	/**
	 * Get dev info.
	 */
	GET_DEV_INFO = 0x03_02,
	/**
	 * Display buffer area.
	 */
	DPY_BUF_AREA = 0x00_37,
	/**
	 * Set vcom command.
	 */
	CMD_VCOM = 0x00_39,
}

/** Base address for the display control register */
const DISPLAY_REG_BASE = 0x10_00;
/**
 * Display control register addresses
 *
 * @enum {number}
 */
enum DisplayReg {
	/** LUT0 Engine Width Height Reg */
	LUT0EWHR = DISPLAY_REG_BASE + 0x00,
	/** LUT0 XY Reg */
	LUT0XYR = DISPLAY_REG_BASE + 0x40,
	/** LUT0 Base Address Reg */
	LUT0BADDR = DISPLAY_REG_BASE + 0x80,
	/** LUT0 Mode and Frame number Reg */
	LUT0MFN = DISPLAY_REG_BASE + 0xc0,
	/** LUT0 and LUT1 Active Flag Reg */
	LUT01AF = DISPLAY_REG_BASE + 0x1_14,
	/** Update Parameter0 Setting Reg */
	UP0SR = DISPLAY_REG_BASE + 0x1_34,
	/** Update Parameter1 Setting Reg */
	UP1SR = DISPLAY_REG_BASE + 0x1_38,
	/** LUT0 Alpha blend and Fill rectangle Value */
	LUT0ABFRV = DISPLAY_REG_BASE + 0x1_3c,
	/** Update Buffer Base Address */
	UPBBADDR = DISPLAY_REG_BASE + 0x1_7c,
	/** LUT0 Image buffer X/Y offset Reg */
	LUT0IMXY = DISPLAY_REG_BASE + 0x1_80,
	/** LUT Status Reg (status of All LUT Engines) */
	LUTAFSR = DISPLAY_REG_BASE + 0x2_24,
	/** Bitmap (1bpp) image color table */
	BGVR = DISPLAY_REG_BASE + 0x2_50,
}

/** Memory converter base register addresses */
const MCSR_BASE_ADDR = 0x02_00;

/**
 * Memory converter register addresses.
 *
 * @enum {number}
 */
enum McsrReg {
	/**
	 * Memory converter register address.
	 */
	MCSR = MCSR_BASE_ADDR,
	/**
	 * Load image buffer address.
	 */
	LISAR = MCSR_BASE_ADDR + 0x00_08,
}

/** biome-ignore-end lint/style/useLiteralEnumMembers: C inheritance */
/** biome-ignore-end lint/style/useNamingConvention: C inheritance */

/**
 * Pin assignments for the it8951 hat.
 */
const pins: PinsConfig = { cs: 8, ready: 24, reset: 17 };

/**
 * Window during which LUTAFSR may still read 0 after DPY_AREA, in ms.
 *
 * DPY_AREA is asynchronous: the command is accepted, then the LUT engine starts
 * a few ms later. The previous wait treated that 0 as "refresh finished", the
 * caller issued SLEEP immediately after, and the clocks were cut in the middle
 * of the waveform - which is exactly why a zone was redrawn and then went blank.
 */
const LUT_START_GRACE_MS = 120;

/** Deadline of a LUT wait, in ms. */
const LUT_TIMEOUT_MS = 20_000;

/** Delay after SYS_RUN before the controller accepts the next command, in ms. */
const WAKE_SETTLE_MS = 50;

/** Largest credible panel dimension, in pixels: guards against a garbled read. */
const MAX_DIMENSION = 4096;

/**
 * Driver of the IT8951 e-paper controller (Waveshare HAT), over SPI.
 *
 * Everything is synchronous native code: it must run where blocking is
 * acceptable. A transfer is bounded by the READY deadline of {@link Spi}.
 */
export class It8951 {
	private info: SystemInfo;
	private readonly spi: Spi;
	private closed = false;
	/** VCOM asked at construction, reapplied after clearSync() resets the controller. */
	private readonly desiredVcom?: number;

	/**
	 * Creates an instance of IT8951. If the voltage is omitted then the controller default of -1.5v is used.
	 * @param vcom Set the voltage of the display.
	 */
	public constructor(vcom?: number) {
		this.spi = new Spi(pins);
		this.setRegister(SysReg.I80CPCR, 0x00_01);
		this.info = this.systemInfo();
		this.desiredVcom = vcom;

		if (vcom !== undefined) {
			this.vcom = vcom;
		}
		this.run();
	}

	/** Pulses RST, then restores what the reset wiped: I/O mode, geometry, VCOM. */
	public reinitialize(): void {
		console.log("it8951: reset");
		this.reset();
		sleepSync(150);

		this.setRegister(SysReg.I80CPCR, 0x00_01);
		this.info = this.systemInfo();
		if (this.desiredVcom !== undefined) {
			this.vcom = this.desiredVcom;
		}
		console.log(`it8951: reinit ${this.info.width}x${this.info.height}`);
	}

	/**
	 * Blanks the panel, entirely synchronously.
	 *
	 * No promise, no timer, no await: this is called from a signal handler, at
	 * the exact moment where the event loop is the least reliable.
	 *
	 * No RST by default. The controller now stays awake between refreshes, so it
	 * has nothing to recover from; pulsing RST here is what made the shutdown
	 * hang (the next transfer waited on a booting controller) and left the
	 * screen drawn. EINK_HARD_RESET=1 re-enables it for a controller known to
	 * be wedged.
	 * @param bandRows Rows per SPI transfer.
	 * @param hardReset Pulse RST and re-init the controller before blanking.
	 */
	public clearSync(bandRows = 128, hardReset = Deno.env.get("EINK_HARD_RESET") === "1"): void {
		if (this.closed) {
			console.log("it8951: already closed, nothing to clear");
			return;
		}

		if (hardReset) {
			this.reinitialize();
		} else {
			console.log("it8951: blanking");
		}

		// A garbled dev-info read (transfer issued during the boot) used to
		// produce a "white" frame of the wrong size, i.e. nothing at all.
		const { width, height } = this.info;
		if (!(width > 0 && height > 0) || width > MAX_DIMENSION || height > MAX_DIMENSION) {
			throw new Error(`it8951: implausible geometry ${width}x${height}, blanking aborted`);
		}

		// Enables all clocks. The panel is driven by the controller, not by the
		// image buffer, so SYS_RUN must precede the transfer.
		this.run();
		sleepSync(WAKE_SETTLE_MS);

		// DPY_AREA displays the buffer, it does not fill it: without this white
		// frame, INIT would re-flash the previous dashboard.
		this.clear(bandRows);

		console.log("it8951: INIT");
		this.waitForDisplayReadySync(LUT_TIMEOUT_MS);

		// SLEEP before the waveform ends disables the clocks mid-refresh and
		// leaves the panel half-cleared, which is worse than not clearing.
		this.sleep();
		this.closed = true;
		console.log("it8951: asleep");
	}

	/**
	 * Fills the image buffer with white, band by band, then flashes it.
	 *
	 * A single 1.3 MB writeBytes() is one blocking native transfer; splitting it
	 * keeps each transaction small and observable. BPP4 packs two pixels per
	 * byte and 0xff is a white nibble twice.
	 * @param bandRows Rows per transfer.
	 */
	public clear(bandRows = 128): void {
		const { width, height } = this.info;
		const bands = Math.ceil(height / bandRows);
		console.log(`it8951: writing white frame in ${bands} band(s)`);

		for (let y = 0; y < height; y += bandRows) {
			const rows = Math.min(bandRows, height - y);
			const white = Buffer.alloc(Math.floor((width * rows) / 2), 0xff);
			this.writePixels(new Rectangle(0, y, width, rows), white, PIXEL_PACKING.BPP4);
		}

		this.displayArea(new Rectangle(0, 0, width, height), WAVEFORM.INIT);
	}

	/** Geometry and firmware of the controller, as last read (no bus traffic). */
	public get geometry(): SystemInfo {
		return this.info;
	}

	/**
	 * Queries the controller for the dev info.
	 */
	public systemInfo(): SystemInfo {
		this.spi.writeWords(Uint16Array.from([SpiPreamble.CMD, UsdefI80Cmd.GET_DEV_INFO]));
		const data = this.spi.readWords(20);
		const decoder = new TextDecoder();

		this.info = {
			width: data[0],
			height: data[1],
			imbufferadr: data[2] | (data[3] << 16),
			firmware: decoder.decode(data.slice(4, 12)).replace(/\0*$/gu, ""),
			lut: decoder.decode(data.slice(12, 20)).replace(/\0*$/gu, ""),
		};

		return this.info;
	}

	/**
	 * Return the voltage
	 */
	public get vcom(): number {
		this.spi.writeWords(Uint16Array.from([SpiPreamble.CMD, UsdefI80Cmd.CMD_VCOM]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, 0]));

		const data = this.spi.readWords(1);
		return data[0];
	}

	/**
	 * Sets the voltage
	 */
	public set vcom(vcom: number) {
		this.spi.writeWords(Uint16Array.from([SpiPreamble.CMD, UsdefI80Cmd.CMD_VCOM]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, 1]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, vcom]));
	}

	/**
	 * Sets register `address` to `value`.
	 *
	 * @param address Address value to set
	 * @param value Value to set
	 */
	public setRegister(address: number | SysReg, value: number): void {
		this.spi.writeWords(Uint16Array.from([SpiPreamble.CMD, It8951Commands.REG_WR]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, address]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, value]));
	}

	/**
	 * Reads register value at `address`
	 *
	 * @param address Address value to read
	 */
	public readRegister(address: number | SysReg): number {
		this.spi.writeWords(Uint16Array.from([SpiPreamble.CMD, It8951Commands.REG_RD]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, address]));
		const data = this.spi.readWords(1);
		return data[0];
	}

	/**
	 * Loads an image to memory without updating display.
	 *
	 * @param area area to load
	 * @param image image data to transfer
	 * @param bpp byte packing of image data
	 * @param [rotate=IMAGE_ROTATION.ROTATE_0] rotate data for storage
	 * @param [endianism=ENDIANNESS.LITTLE] image data endianness
	 */
	public writePixels(
		area: Rectangle,
		image: Buffer,
		bpp: PIXEL_PACKING,
		rotate: IMAGE_ROTATION = IMAGE_ROTATION.ROTATE_0,
		endianism: ENDIANNESS = ENDIANNESS.LITTLE,
	): void {
		this.setRegister(McsrReg.LISAR + 2, (this.info.imbufferadr >> 16) & 0x00_00_ff_ff);
		this.setRegister(McsrReg.LISAR, this.info.imbufferadr & 0x00_00_ff_ff);

		// Setting argument for load image start
		const settings =
			(endianism << 8) | // byte packings
			(bpp << 4) | // pixel format
			rotate; // rotation

		this.spi.writeWords(Uint16Array.from([SpiPreamble.CMD, It8951Commands.LD_IMG_AREA]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, settings, area.x, area.y, area.width, area.height]));
		this.spi.writeBytes(
			Uint8Array.from(Buffer.concat([Buffer.from([SpiPreamble.WRITE >> 8, SpiPreamble.WRITE]), image])),
		);
		this.spi.writeWords(Uint16Array.from([SpiPreamble.CMD, It8951Commands.LD_IMG_END]));
	}

	/**
	 * Updates a region of the screen with a previously loaded image.
	 *
	 * @param clip area to display
	 * @param mode waveform mode to update display
	 */
	public displayArea(area?: Rectangle, mode = WAVEFORM.GC16): void {
		let newArea = area;
		if (!newArea) {
			newArea = new Rectangle(0, 0, this.info.width, this.info.height);
		}
		this.spi.writeWords(Uint16Array.from([SpiPreamble.CMD, UsdefI80Cmd.DPY_AREA]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, newArea.x]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, newArea.y]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, newArea.width]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, newArea.height]));
		this.spi.writeWords(Uint16Array.from([SpiPreamble.WRITE, mode]));
	}

	/**
	 * Issues the display running command.
	 *
	 * Enables all clocks and goes to active state.
	 *
	 */
	public run(): void {
		this.spi.writeWords(Uint16Array.from([SpiPreamble.CMD, It8951Commands.SYS_RUN]));
	}

	/**
	 * Issues the display standby command.
	 *
	 * Gate off clocks and go to standby state.
	 */
	public standby(): void {
		this.spi.writeWords(Uint16Array.from([SpiPreamble.CMD, It8951Commands.STANDBY]));
	}

	/**
	 * Issues the display sleep command.
	 *
	 * Disables all clocks and goes to sleep state.
	 */
	public sleep(): void {
		this.spi.writeWords(Uint16Array.from([SpiPreamble.CMD, It8951Commands.SLEEP]));
	}

	/**
	 * Returns a promise that resolves when the waveform has finished.
	 *
	 * DPY_AREA is asynchronous: LUTAFSR reads 0 between the command and the
	 * engine start. Resolving on that 0 made the caller issue SLEEP while the
	 * refresh had not begun, so the area went white right after being drawn.
	 * Wait for the engine to start (bounded by LUT_START_GRACE_MS), then for it
	 * to go idle again.
	 * @param timeoutMs Maximum wait.
	 */
	public async waitForDisplayReady(timeoutMs = LUT_TIMEOUT_MS): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		const startDeadline = Math.min(deadline, Date.now() + LUT_START_GRACE_MS);
		let started = false;

		while (true) {
			if (this.readRegister(DisplayReg.LUTAFSR) !== 0) {
				started = true;
			} else if (started) {
				return;
			} else if (Date.now() >= startDeadline) {
				// Nothing was launched: there is no waveform to wait for.
				return;
			}

			if (Date.now() >= deadline) break;
			// biome-ignore lint/performance/noAwaitInLoops: polling
			await new Promise<void>((resolve) => setTimeout(resolve, 10));
		}

		throw new Error(`it8951: LUT still busy after ${timeoutMs} ms`);
	}

	/**
	 * Waits for the LUT engines to go idle, with a deadline, without yielding.
	 *
	 * Same rationale as clearSync(): setTimeout does not fire when the event
	 * loop is blocked, so the deadline has to be checked in a synchronous loop.
	 * Same start-grace rule as waitForDisplayReady().
	 * @param ms Maximum wait.
	 */
	public waitForDisplayReadySync(ms: number): void {
		const deadline = Date.now() + ms;
		const startDeadline = Math.min(deadline, Date.now() + LUT_START_GRACE_MS);
		let started = false;

		while (Date.now() < deadline) {
			if (this.readRegister(DisplayReg.LUTAFSR) !== 0) {
				started = true;
			} else if (started) {
				return;
			} else if (Date.now() >= startDeadline) {
				return;
			}
			sleepSync(10);
		}

		console.warn(`it8951: LUT still busy after ${ms} ms`);
	}

	/**
	 * Resets the controller.
	 */
	public reset(): void {
		this.spi.reset();
	}
}
