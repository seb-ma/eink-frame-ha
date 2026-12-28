import { assertEquals } from "jsr:@std/assert@^1";
import { FakeTime } from "jsr:@std/testing@^1/time";
import { startWatchdog } from "./watchdog.ts";

Deno.test("the watchdog is notified four times per period, until stopped", () => {
	const time = new FakeTime();
	try {
		let beats = 0;
		const stop = startWatchdog("120000000", () => {
			beats++;
			return Promise.resolve();
		});
		assertEquals(beats, 1);
		time.tick(120_000);
		assertEquals(beats, 5);
		stop();
		time.tick(120_000);
		assertEquals(beats, 5);
	} finally {
		time.restore();
	}
});

Deno.test("without a watchdog period nothing is notified", () => {
	let beats = 0;
	startWatchdog("", () => {
		beats++;
		return Promise.resolve();
	})();
	assertEquals(beats, 0);
});
