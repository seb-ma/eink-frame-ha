import { assertEquals } from "jsr:@std/assert@^1";
import { Rectangle } from "../util/geometry.ts";
import { analyseFrame } from "./frameAnalysis.ts";
import { makeClassifier, padAndAlign, planZones } from "./zonePlanner.ts";

const W = 200;
const H = 100;

Deno.test("an unchanged frame yields no zone", () => {
	const frame = Buffer.alloc(W * H, 255);
	const diff = analyseFrame(Buffer.from(frame), W, H, frame);
	assertEquals(planZones(diff, makeClassifier(diff)), []);
});

Deno.test("a changed block yields one zone around it", () => {
	const before = Buffer.alloc(W * H, 255);
	const after = Buffer.from(before);
	for (let y = 40; y < 56; y++) for (let x = 80; x < 120; x++) after[y * W + x] = 0;

	const diff = analyseFrame(after, W, H, before);
	const zones = planZones(diff, makeClassifier(diff));
	assertEquals(zones.length, 1);
	assertEquals(zones[0].contains(new Rectangle(80, 40, 40, 16)), true);
});

Deno.test("padAndAlign applies the margin on every side and aligns to 8 columns", () => {
	const area = padAndAlign(new Rectangle(83, 43, 10, 10), W, H);
	assertEquals(area.left % 8, 0);
	assertEquals(area.right % 8, 0);
	assertEquals(area.contains(new Rectangle(75, 35, 26, 26)), true);
});
