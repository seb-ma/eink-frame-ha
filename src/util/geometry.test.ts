import { assertEquals } from "jsr:@std/assert@^1";
import { alignDown, alignUp, Rectangle } from "./geometry.ts";

Deno.test("Rectangle edges and union", () => {
	const a = new Rectangle(10, 20, 30, 40);
	assertEquals([a.left, a.top, a.right, a.bottom, a.area], [10, 20, 40, 60, 1200]);
	const u = a.union(new Rectangle(0, 0, 5, 5));
	assertEquals(u.toString(), new Rectangle(0, 0, 40, 60).toString());
	assertEquals(a.contains(new Rectangle(12, 22, 5, 5)), true);
});

Deno.test("alignment helpers", () => {
	assertEquals(alignDown(13, 8), 8);
	assertEquals(alignUp(13, 8, 100), 16);
	assertEquals(alignUp(99, 8, 100), 100);
});
