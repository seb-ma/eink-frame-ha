/**
 * Mock mode end to end: the simulated I2C devices feed the HTTP API, with no
 * hardware and no temp file.
 */
import { assert, assertEquals } from "jsr:@std/assert@^1";
import { FakeTime } from "jsr:@std/testing@^1/time";
import { I2cService, TICK_MS } from "./i2c/i2cService.ts";
import { createMockBackend } from "./i2c/native.ts";
import { startSensorServer } from "./sensors/sensorServer.ts";

const touchPad = { enabled: true, address: 0x5a, touchThreshold: 12, releaseThreshold: 6 };
const bme680 = { enabled: true, address: 0x77, temperatureOffset: 0, configFile: "", stateFile: "" };

Deno.test("the mock sensor is served by the HTTP API once its first reading is in", async () => {
	const service = new I2cService({ backend: createMockBackend(), touchPad, bme680 });
	const server = startSensorServer(0, () => service.latestReading);
	const base = `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`;

	try {
		// Before the first reading the API says so, instead of serving made-up zeros.
		const early = await fetch(`${base}/api/bme680`);
		assertEquals(early.status, 503);
		await early.body?.cancel();

		// The fake clock must exist before start(): it schedules the first tick.
		const time = new FakeTime();
		try {
			service.start();
			await time.tickAsync(TICK_MS * 5);
		} finally {
			time.restore();
		}

		const response = await fetch(`${base}/api/bme680`);
		assertEquals(response.status, 200);
		const payload = await response.json();
		for (const key of ["temperature", "humidity", "iaq", "iaq_accuracy", "raw_temp"]) {
			assert(typeof payload[key] === "number", `${key} is served`);
		}
		assert(payload.temperature > 15 && payload.temperature < 30);

		const health = await fetch(`${base}/health`);
		assertEquals(await health.text(), "ok");
	} finally {
		service.stop();
		await server.shutdown();
	}
});

Deno.test("the mock pads never press anything", async () => {
	const service = new I2cService({ backend: createMockBackend(), touchPad, bme680: { ...bme680, enabled: false } });
	const touches: number[] = [];
	service.onTouch((pad) => touches.push(pad));
	const time = new FakeTime();
	try {
		service.start();
		await time.tickAsync(TICK_MS * 10);
	} finally {
		service.stop();
		time.restore();
	}
	assertEquals(touches, []);
});
