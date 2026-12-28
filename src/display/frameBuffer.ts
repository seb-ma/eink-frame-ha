/**
 * Copying rectangular regions in and out of raw grayscale frames.
 * @packageDocumentation
 */
import { Buffer } from "node:buffer";
import type { Rectangle } from "../util/geometry.ts";
import type { Grayscale } from "./frameAnalysis.ts";

/**
 * Copies a rectangular region of a frame into a new buffer.
 * @param frame Full frame, rows packed.
 * @param frameWidth Width of the frame.
 * @param frameHeight Height of the frame.
 * @param area Region to extract, inside the frame.
 * @returns The region's pixels, or an empty buffer (and a warning) when the region is invalid.
 */
export function extractArea(frame: Grayscale, frameWidth: number, frameHeight: number, area: Rectangle): Grayscale {
	if (
		area.left < 0 ||
		area.top < 0 ||
		area.right > frameWidth ||
		area.bottom > frameHeight ||
		area.width <= 0 ||
		area.height <= 0
	) {
		console.warn("invalid area skipped", { area: area.toString(), frameWidth, frameHeight });
		return Buffer.alloc(0);
	}

	// Every byte is written by the copy() calls below.
	const pixels = Buffer.allocUnsafe(area.width * area.height);

	for (let y = 0; y < area.height; y++) {
		const source = (area.top + y) * frameWidth + area.left;
		frame.copy(pixels, y * area.width, source, source + area.width);
	}

	return pixels;
}

/**
 * Writes a region back into a frame: the opposite of {@link extractArea}.
 * Does nothing when the sizes do not match.
 * @param frame Full frame, modified in place.
 * @param frameWidth Width of the frame.
 * @param frameHeight Height of the frame.
 * @param area Where the region goes.
 * @param pixels The region's pixels, `area.width * area.height` of them.
 */
export function patchArea(
	frame: Grayscale,
	frameWidth: number,
	frameHeight: number,
	area: Rectangle,
	pixels: Grayscale,
): void {
	if (frame.length !== frameWidth * frameHeight) return;
	if (pixels.length !== area.width * area.height) return;

	for (let y = 0; y < area.height; y++) {
		const source = y * area.width;
		frame.set(pixels.subarray(source, source + area.width), (area.top + y) * frameWidth + area.left);
	}
}
