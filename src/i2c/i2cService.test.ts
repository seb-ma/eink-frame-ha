/** Behaviour of the single I2C loop, with a scripted bus and a fake clock. */
import { assert, assertEquals } from "jsr:@std/assert@^1";
import { FakeTime } from "jsr:@std/testing@^1/time";
import { ScriptedBackend } from "../testing/fakes.ts";
import { I2cService, MAX_SENSOR_ERRORS, RETRY_DELAY_MS, TICK_MS } from "./i2cService.ts";
import { AT42_CHANNEL_PADS, at42PadMask } from "./padEdges.ts";

const touchPad = { enabled: true, address: 0x5a, touchThreshold: 12, releaseThreshold: 6 };
const bme680 = { enabled: true, address: 0x77, temperatureOffset: 1.3, configFile: "c", stateFile: "s" };

/** Runs `body` with a service on a scripted backend and a fake clock, and always stops it. */
async function withService(
	options: { pads?: boolean; sensor?: boolean },
	body: (context: {
		backend: ScriptedBackend;
		service: I2cService;
		time: FakeTime;
		touches: number[];
	}) => Promise<void>,
): Promise<void> {
	const time = new FakeTime();
	const backend = new ScriptedBackend();
	const service = new I2cService({
		backend,
		touchPad: { ...touchPad, enabled: options.pads ?? true },
		bme680: { ...bme680, enabled: options.sensor ?? true },
	});
	const touches: number[] = [];
	service.onTouch((pad) => touches.push(pad));
	try {
		await body({ backend, service, time, touches });
	} finally {
		service.stop();
		time.restore();
	}
}

Deno.test("a pad press is reported once, on the rising edge", () =>
	withService({}, async ({ backend, service, time, touches }) => {
		backend.masks = [0, 0b100, 0b100, 0b100, 0, 0b100, 0];
		service.start();
		await time.tickAsync(TICK_MS * 10);
		assertEquals(touches, [2, 2]);
	}));

Deno.test("two devices share the bus through one loop: the sensor reading is kept with its time", () =>
	withService({}, async ({ backend, service, time }) => {
		assertEquals(service.latestReading, undefined);
		backend.readings = [backend.sample()];
		service.start();
		await time.tickAsync(TICK_MS * 3);

		const latest = service.latestReading;
		assert(latest);
		assertEquals(latest.reading.iaqAccuracy, 3);
		assert(Math.abs(latest.receivedAt - Date.now()) < 1_000);
		assertEquals(backend.calls.filter((call) => call === "open").length, 1, "the bus is opened once, for both devices");
	}));

Deno.test("without a bus (not root, addon missing) start() does not throw and nothing is polled", () =>
	withService({}, async ({ backend, service, time, touches }) => {
		backend.busBroken = true;
		backend.masks = [1];
		service.start();
		await time.tickAsync(TICK_MS * 10);
		assertEquals(touches, []);
		assertEquals(backend.calls, ["open"]);
	}));

Deno.test("a pad controller that does not answer is retried every 30 s", () =>
	withService({ sensor: false }, async ({ backend, service, time, touches }) => {
		backend.padsMissing = 1;
		backend.masks = [0, 1];
		service.start();
		await time.tickAsync(TICK_MS * 5);
		assertEquals(backend.calls.filter((call) => call === "mpr121Begin").length, 1);

		await time.tickAsync(RETRY_DELAY_MS + TICK_MS * 3);
		assertEquals(backend.calls.filter((call) => call === "mpr121Begin").length, 2);
		assertEquals(touches, [0], "once the device is back, its pads work");
	}));

Deno.test("a missing sensor does not prevent the pads from working", () =>
	withService({}, async ({ backend, service, time, touches }) => {
		backend.sensorMissing = 1;
		backend.masks = [0, 0b10];
		service.start();
		await time.tickAsync(TICK_MS * 5);
		assertEquals(touches, [1]);
		assertEquals(service.latestReading, undefined);
	}));

Deno.test("repeated bus errors close the pads, which are reopened after the retry delay", () =>
	withService({ sensor: false }, async ({ backend, service, time }) => {
		backend.padErrors = true;
		service.start();
		await time.tickAsync(TICK_MS * 15);
		assertEquals(backend.calls.filter((call) => call === "mpr121Begin").length, 1);

		backend.padErrors = false;
		await time.tickAsync(RETRY_DELAY_MS + TICK_MS * 3);
		assertEquals(backend.calls.filter((call) => call === "mpr121Begin").length, 2);
	}));

Deno.test("a throwing touch listener does not stop the loop", () =>
	withService({ sensor: false }, async ({ backend, service, time, touches }) => {
		service.onTouch(() => {
			throw new Error("listener bug");
		});
		backend.masks = [0, 1, 0, 2];
		service.start();
		await time.tickAsync(TICK_MS * 8);
		assertEquals(touches, [0, 1]);
	}));

Deno.test("isolated sensor errors are retried without restarting the sensor", () =>
	withService({ pads: false }, async ({ backend, service, time }) => {
		backend.sensorErrors = MAX_SENSOR_ERRORS - 1;
		backend.readings = [backend.sample()];
		service.start();
		await time.tickAsync(TICK_MS * 10);
		assert(service.latestReading);
		assert(!backend.calls.includes("bme680End"));
	}));

Deno.test("repeated sensor errors restart the sensor after the retry delay", () =>
	withService({ pads: false }, async ({ backend, service, time }) => {
		backend.sensorErrors = MAX_SENSOR_ERRORS;
		service.start();
		await time.tickAsync(TICK_MS * 10);
		assert(backend.calls.includes("bme680End"));

		await time.tickAsync(RETRY_DELAY_MS + TICK_MS * 3);
		assertEquals(backend.calls.filter((call) => call === "bme680Begin").length, 2);
	}));

Deno.test("the directory of the BSEC state is created before the sensor starts", () => {
	const root = Deno.makeTempDirSync();
	const service = new I2cService({
		backend: new ScriptedBackend(),
		touchPad: { ...touchPad, enabled: false },
		bme680: { ...bme680, stateFile: `${root}/data/bsec_iaq.state` },
	});
	try {
		service.start();
		assert(Deno.statSync(`${root}/data`).isDirectory);
	} finally {
		service.stop();
		Deno.removeSync(root, { recursive: true });
	}
});

Deno.test("stop() saves the sensor state, releases the bus and ends the polling", () =>
	withService({}, async ({ backend, service, time, touches }) => {
		service.start();
		await time.tickAsync(TICK_MS * 3);
		service.stop();
		assert(backend.calls.includes("bme680End"));
		assertEquals(backend.calls.at(-1), "close");

		backend.masks = [1];
		await time.tickAsync(TICK_MS * 10);
		assertEquals(touches, []);
	}));

Deno.test("without an MPR121, an AT42QT2120 is used and its channels are turned into pads", () =>
	withService({ sensor: false }, async ({ backend, service, time, touches }) => {
		backend.padsMissing = 1;
		backend.at42Present = true;
		// Channel 8 is wired where pad 0 was, channel 0 where pad 7 was.
		backend.masks = [0, 1 << 8, 0, 1 << 0, 0, 1 << 11];
		service.start();
		await time.tickAsync(TICK_MS * 10);
		assertEquals(touches, [0, 7, 11]);
	}));

Deno.test("an MPR121 is used when present, without looking for another controller", () =>
	withService({ sensor: false }, async ({ backend, service, time }) => {
		backend.at42Present = true;
		service.start();
		await time.tickAsync(TICK_MS * 3);
		assert(!backend.calls.includes("at42Begin"));
	}));

Deno.test("each pad is wired to exactly one channel of the AT42QT2120", () => {
	assertEquals(
		AT42_CHANNEL_PADS.toSorted((a, b) => a - b),
		[...Array(12).keys()],
	);
	assertEquals(at42PadMask(0xfff), 0xfff);
	assertEquals(at42PadMask(0), 0);
});
