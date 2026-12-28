import { assertEquals, assertThrows } from "jsr:@std/assert@^1";
import { WAVEFORM } from "../panel/it8951Types.ts";
import { packingFor, packPixels } from "./waveform.ts";

Deno.test("packing follows the waveform", () => {
	assertEquals(packingFor(WAVEFORM.DU4), "bpp2");
	assertEquals(packingFor(WAVEFORM.GC16), "bpp4");
});

Deno.test("bpp4 packs two pixels per byte, high byte of the word first", () => {
	const packed = packPixels(Buffer.from([0x10, 0x20, 0x30, 0x40]), "bpp4");
	assertEquals([...packed], [0x40 | 0x03, 0x20 | 0x01]);
});

Deno.test("bpp2 packs four tones per byte", () => {
	const packed = packPixels(Buffer.from([0, 85, 170, 255, 255, 255, 255, 255]), "bpp2");
	assertEquals([...packed], [0xff, 0b11100100]);
});

Deno.test("bpp2 rejects an unaligned buffer", () => {
	assertThrows(() => packPixels(Buffer.alloc(7), "bpp2"));
});
