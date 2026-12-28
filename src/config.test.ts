import { assertEquals, assertThrows } from "jsr:@std/assert@^1";
import { parseConfig } from "./config.ts";

const minimal = { vcomEink: 1500, homeAssistantUrl: "http://ha", homeAssistantToken: "t", dashboardPath: "/a" };

Deno.test("defaults are applied and a single path becomes a list", () => {
	const config = parseConfig(minimal);
	assertEquals(config.dashboardPaths, ["/a"]);
	assertEquals(config.serverPort, 8080);
	assertEquals(config.touchPad.address, 0x5a);
	assertEquals(config.bme680.address, 0x77);
});

Deno.test("hexadecimal strings are accepted for addresses", () => {
	assertEquals(parseConfig({ ...minimal, bme680: { address: "0x76" } }).bme680.address, 0x76);
});

Deno.test("invalid configurations are rejected", () => {
	assertThrows(() => parseConfig({ ...minimal, dashboardPath: [] }));
	assertThrows(() => parseConfig({ ...minimal, vcomEink: "abc" }));
	assertThrows(() => parseConfig(null));
});

Deno.test("a dashboard without a name is named after its path", () => {
	const config = parseConfig({
		vcomEink: 1,
		homeAssistantUrl: "http://ha",
		homeAssistantToken: "t",
		dashboardPath: ["/a/eink", "/a/eink-map"],
		dashboardName: ["Accueil"],
	});
	assertEquals(config.dashboardNames, ["Accueil", "eink-map"]);
});
