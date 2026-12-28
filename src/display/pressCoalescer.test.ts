import { assertEquals } from "jsr:@std/assert@^1";
import { sleep } from "../util/async.ts";
import { type Press, PressCoalescer } from "./pressCoalescer.ts";

Deno.test("a burst of presses ends with only the last one", async () => {
	const accepted: string[] = [];
	const settled: Press[] = [];
	const coalescer = new PressCoalescer(
		{ onAccepted: () => accepted.push("x"), onSettled: (press) => settled.push(press) },
		20,
	);

	coalescer.submit({ path: "a" }, "home");
	coalescer.submit({ path: "b" }, "home");
	await coalescer.settled;
	await sleep(60);

	assertEquals(accepted.length, 2);
	assertEquals(
		settled.map((press) => press.path),
		["b"],
	);
});

Deno.test("asking for the dashboard already shown is not a press", async () => {
	let accepted = 0;
	const coalescer = new PressCoalescer({ onAccepted: () => accepted++, onSettled: () => {} }, 10);
	coalescer.submit({ path: "home" }, "home");
	await sleep(30);
	assertEquals(accepted, 0);
});
