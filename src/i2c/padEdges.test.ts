import { assertEquals } from "jsr:@std/assert@^1";
import { PadEdgeDetector } from "./padEdges.ts";

Deno.test("only rising edges are reported", () => {
	const detector = new PadEdgeDetector();
	assertEquals(detector.update(0b101), [0, 2]);
	assertEquals(detector.update(0b101), []);
	assertEquals(detector.update(0b100), []);
	assertEquals(detector.update(0b110), [1]);
	detector.reset();
	assertEquals(detector.update(0b110), [1, 2]);
});

Deno.test("bits beyond the 12 pads are ignored", () => {
	assertEquals(new PadEdgeDetector().update(1 << 13), []);
});
