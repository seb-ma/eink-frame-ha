/**
 * HTTP API exposing the sensor values, read by Home Assistant.
 *
 * - `GET /api/bme680` : latest BME680 reading (JSON), 503 while there is none
 * - `GET /health`     : "ok"
 * @packageDocumentation
 */
import { type TimedReading, toApiPayload } from "./bme680Reading.ts";

/** A reading older than this is not served: the sensor loop is stuck or the sensor is gone. */
export const STALE_AFTER_MS = 5 * 60_000;

const JSON_HEADERS = { "Content-Type": "application/json" };

/**
 * Builds the response to a request. Separate from the server so it can be tested.
 * @param url Requested URL.
 * @param latest Latest reading, if any.
 * @param now Current time, `Date.now()`.
 */
export function handleRequest(url: URL, latest: TimedReading | undefined, now: number): Response {
	if (url.pathname === "/api/bme680") {
		if (!latest) return Response.json({ error: "sensor unavailable" }, { status: 503, headers: JSON_HEADERS });
		if (now - latest.receivedAt > STALE_AFTER_MS) {
			return Response.json({ error: "sensor reading is stale" }, { status: 503, headers: JSON_HEADERS });
		}
		return Response.json(toApiPayload(latest.reading), { headers: JSON_HEADERS });
	}

	if (url.pathname === "/health") return new Response("ok");

	return new Response("not found", { status: 404 });
}

/**
 * Starts the HTTP server.
 * @param port TCP port, on every interface.
 * @param getLatest Returns the latest sensor reading.
 */
export function startSensorServer(port: number, getLatest: () => TimedReading | undefined): Deno.HttpServer {
	return Deno.serve({ port, hostname: "0.0.0.0" }, (request) =>
		handleRequest(new URL(request.url), getLatest(), Date.now()),
	);
}
