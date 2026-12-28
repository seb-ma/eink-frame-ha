import { assertEquals } from "jsr:@std/assert@^1";
import type { Bme680Reading } from "./bme680Reading.ts";
import { handleRequest, STALE_AFTER_MS } from "./sensorServer.ts";

const reading = { temperature: 21.123456, rawTemperature: 22 } as unknown as Bme680Reading;
const url = (path: string) => new URL(`http://x${path}`);

Deno.test("503 without a reading", () => {
	assertEquals(handleRequest(url("/api/bme680"), undefined, 0).status, 503);
});

Deno.test("200 with a fresh reading, 503 once stale", () => {
	const latest = { reading, receivedAt: 1000 };
	assertEquals(handleRequest(url("/api/bme680"), latest, 2000).status, 200);
	assertEquals(handleRequest(url("/api/bme680"), latest, 1000 + STALE_AFTER_MS + 1).status, 503);
});

Deno.test("health and unknown routes", () => {
	assertEquals(handleRequest(url("/health"), undefined, 0).status, 200);
	assertEquals(handleRequest(url("/nope"), undefined, 0).status, 404);
});
