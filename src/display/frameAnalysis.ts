/**
 * Pixel-level analysis of captured frames: what changed since the last frame,
 * and whether a region can be drawn with the four-tone DU4 waveform.
 *
 * Pure functions over raw 8-bit grayscale buffers (one byte per pixel, rows
 * packed, no padding), so they can be tested without a browser or a panel.
 * @packageDocumentation
 */
import type { Buffer } from "node:buffer";
import { Rectangle } from "../util/geometry.ts";

/** Raw 8-bit grayscale pixels. */
export type Grayscale = Buffer;

/** Side of the blocks used by the change detector, in pixels. */
export const BLOCK_SIZE = 4;

/** Per-pixel delta above which a pixel counts as changed. */
export const MIN_DIFF = 15;

/** Area under which a changed region is ignored, in pixels. */
export const MIN_AREA = 80;

/**
 * The four gray tones DU4 can address: tones 1, 6, 11 and 16 of the 16-tone
 * scale, i.e. 0, 85, 170 and 255 in 8 bits.
 */
const DU4_TONES = [0, 85, 170, 255] as const;

/** Distance to the nearest DU4 tone above which a pixel counts as off-tone. */
const DU4_TOLERANCE = 32;

/** A pixel darker than this is ink: DU4 cannot render it as white. */
export const INK_LEVEL = 255 - DU4_TOLERANCE;

/** Share of the zone's *ink* that DU4 cannot render faithfully. */
const DU4_MAX_OFF_TONE = 0.15;

/** Ink pixels below which a zone counts as blank, hence DU4-safe. */
const DU4_MIN_INK = 32;

/** Per-value flag: 1 when the value is farther than DU4_TOLERANCE from every tone DU4 can address. */
const OFF_TONE_LUT = new Uint8Array(256);

/** Per-value flag: 1 when the pixel is darker than DU4's white tolerance. */
const INK_LUT = new Uint8Array(256);

for (let value = 0; value < 256; value++) {
	const nearest = Math.min(3, Math.round(value / 85));
	OFF_TONE_LUT[value] = Math.abs(value - DU4_TONES[nearest]) > DU4_TOLERANCE ? 1 : 0;
	INK_LUT[value] = value < INK_LEVEL ? 1 : 0;
}

/**
 * Result of one diff pass over a capture.
 *
 * Only the changed blocks are computed up front. The per-block ink and off-tone
 * counts are filled on demand by {@link areaFitsDu4}, so the blocks no zone ever
 * covers cost nothing.
 */
export interface FrameDiff {
	/** Per block (row-major): 1 when the block changed since the previous frame. */
	changed: Uint8Array;
	/** Per block: pixels farther than the tolerance from every DU4 tone (valid when `statsKnown` is 1). */
	offTone: Uint8Array;
	/** Per block: ink pixels (valid when `statsKnown` is 1). */
	ink: Uint8Array;
	/** Per block: 1 once `offTone` and `ink` have been computed. */
	statsKnown: Uint8Array;
	/** Number of blocks per row. */
	blockW: number;
	/** Number of block rows. */
	blockH: number;
	/** Frame width in pixels. */
	width: number;
	/** Frame height in pixels. */
	height: number;
	/** The analysed frame. */
	screenshot: Grayscale;
}

/** The frame as 32-bit words, or undefined when its rows do not fall on words. */
function asWords(frame: Grayscale, width: number): Uint32Array | undefined {
	if (width % BLOCK_SIZE !== 0 || frame.byteOffset % 4 !== 0 || frame.length % 4 !== 0) return undefined;
	return new Uint32Array(frame.buffer, frame.byteOffset, frame.length / 4);
}

/**
 * Single pass over the frame that marks the changed 4x4 blocks.
 *
 * Each 4-pixel run is first compared with the native memcmp of `Buffer.compare`:
 * a run that did not move never enters the JavaScript loop.
 * @param screenshot Current frame.
 * @param width Frame width.
 * @param height Frame height.
 * @param previous Previous frame, or undefined when nothing can be compared: every block then counts as changed.
 * @param minDiff Per-pixel delta above which a pixel counts as changed.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: hot loop over every pixel, kept flat on purpose
export function analyseFrame(
	screenshot: Grayscale,
	width: number,
	height: number,
	previous?: Grayscale,
	minDiff = MIN_DIFF,
): FrameDiff {
	const blockW = Math.ceil(width / BLOCK_SIZE);
	const blockH = Math.ceil(height / BLOCK_SIZE);
	const count = blockW * blockH;
	// A frame of another size cannot be compared pixel to pixel.
	const reference = previous !== undefined && previous.length === screenshot.length ? previous : undefined;
	const changed = new Uint8Array(count);
	// Rows of 4 pixels compared as one word: one native call per row of each block
	// kept the event loop, hence the sensor and the pads, waiting.
	const words = reference && asWords(screenshot, width);
	const referenceWords = reference && asWords(reference, width);

	for (let by = 0; by < blockH; by++) {
		const y0 = by * BLOCK_SIZE;
		const y1 = Math.min(y0 + BLOCK_SIZE, height);

		for (let bx = 0; bx < blockW; bx++) {
			const x0 = bx * BLOCK_SIZE;
			const runLength = Math.min(x0 + BLOCK_SIZE, width) - x0;

			let isChanged = reference ? 0 : 1;

			if (reference) {
				for (let y = y0; y < y1 && isChanged === 0; y++) {
					const start = y * width + x0;
					const end = start + runLength;
					if (words && referenceWords && words[start >> 2] === referenceWords[start >> 2]) continue;
					for (let i = start; i < end; i++) {
						const delta = screenshot[i] - reference[i];
						if (delta > minDiff || delta < -minDiff) {
							isChanged = 1;
							break;
						}
					}
				}
			}

			changed[by * blockW + bx] = isChanged;
		}
	}

	return {
		changed,
		offTone: new Uint8Array(count),
		ink: new Uint8Array(count),
		statsKnown: new Uint8Array(count),
		blockW,
		blockH,
		width,
		height,
		screenshot,
	};
}

/** Computes the ink and off-tone counts of one block, once. */
function ensureBlockStats(diff: FrameDiff, bx: number, by: number): void {
	const block = by * diff.blockW + bx;
	if (diff.statsKnown[block] === 1) return;
	diff.statsKnown[block] = 1;

	const x0 = bx * BLOCK_SIZE;
	const y0 = by * BLOCK_SIZE;
	const x1 = Math.min(x0 + BLOCK_SIZE, diff.width);
	const y1 = Math.min(y0 + BLOCK_SIZE, diff.height);

	let off = 0;
	let inkPixels = 0;

	for (let y = y0; y < y1; y++) {
		const rowOffset = y * diff.width;
		for (let x = x0; x < x1; x++) {
			const value = diff.screenshot[rowOffset + x];
			off += OFF_TONE_LUT[value];
			inkPixels += INK_LUT[value];
		}
	}

	diff.offTone[block] = off;
	diff.ink[block] = inkPixels;
}

/**
 * The DU4 rule: a zone can use the four-tone waveform when the share of its
 * *ink* that DU4 cannot render faithfully is small. A blank zone has nothing to
 * mis-render.
 * @param offTone Ink pixels farther than the tolerance from every DU4 tone.
 * @param ink Ink pixels of the zone.
 */
export function fitsFourTones(offTone: number, ink: number): boolean {
	if (ink < DU4_MIN_INK) return true;
	return offTone / ink <= DU4_MAX_OFF_TONE;
}

/**
 * Tells whether a zone can be refreshed with the four-tone waveform.
 *
 * The measure is the share of the zone's ink that DU4 cannot render faithfully,
 * not the share of its surface.
 * @param area Zone to measure.
 * @param diff Frame analysis holding the per-block counters.
 */
export function areaFitsDu4(area: Rectangle, diff: FrameDiff): boolean {
	const bx0 = Math.max(0, (area.left / BLOCK_SIZE) | 0);
	const by0 = Math.max(0, (area.top / BLOCK_SIZE) | 0);
	const bx1 = Math.min(diff.blockW, Math.ceil(area.right / BLOCK_SIZE));
	const by1 = Math.min(diff.blockH, Math.ceil(area.bottom / BLOCK_SIZE));

	let off = 0;
	let inkPixels = 0;

	for (let by = by0; by < by1; by++) {
		for (let bx = bx0; bx < bx1; bx++) {
			ensureBlockStats(diff, bx, by);
			const block = by * diff.blockW + bx;
			off += diff.offTone[block];
			inkPixels += diff.ink[block];
		}
	}

	return fitsFourTones(off, inkPixels);
}

/**
 * Counts the off-tone and ink pixels of a raw grayscale buffer.
 * @param buffer Raw 8-bit grayscale pixels.
 */
export function bufferStats(buffer: Grayscale): { offTone: number; ink: number } {
	let offTone = 0;
	let ink = 0;

	for (let i = 0; i < buffer.length; i++) {
		const value = buffer[i];
		offTone += OFF_TONE_LUT[value];
		ink += INK_LUT[value];
	}

	return { offTone, ink };
}

/**
 * Tells whether two raw grayscale buffers of the same length differ by more than
 * `minDiff` anywhere.
 */
export function bufferDiffers(a: Grayscale, b: Grayscale, minDiff = MIN_DIFF): boolean {
	for (let i = 0; i < a.length; i++) {
		const delta = a[i] - b[i];
		if (delta > minDiff || delta < -minDiff) return true;
	}

	return false;
}

/**
 * Counts the pixels a refresh turns from ink into paper.
 *
 * Those, and only those, ghost: a direct-update waveform drives them with a
 * pulse too short to reach white, so the stroke of the previous digit stays
 * readable under the new one.
 * @param previous What the panel shows now, if known.
 * @param next Buffer about to be displayed.
 */
export function countWhitened(previous: Grayscale | undefined, next: Grayscale): number {
	if (!previous || previous.length !== next.length) return 0;

	let whitened = 0;
	for (let i = 0; i < next.length; i++) {
		if (previous[i] < INK_LEVEL && next[i] >= INK_LEVEL) whitened++;
	}

	return whitened;
}

/**
 * Bounding boxes of the groups of adjacent changed blocks.
 *
 * Groups are found with a flood fill (4-connectivity); a group smaller than
 * `minArea` pixels is ignored.
 * @param diff Frame analysis.
 * @param minArea Minimum area in pixels for a rectangle to be kept.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one flood fill, clearer in one piece
export function changedAreas(diff: FrameDiff, minArea = MIN_AREA): Rectangle[] {
	const { changed, blockW, blockH, width, height } = diff;
	const visited = new Uint8Array(blockW * blockH);
	const areas: Rectangle[] = [];
	const stack: number[] = [];

	for (let start = 0; start < changed.length; start++) {
		if (changed[start] === 0 || visited[start] === 1) continue;

		let minBx = blockW;
		let maxBx = 0;
		let minBy = blockH;
		let maxBy = 0;

		visited[start] = 1;
		stack.push(start);

		while (stack.length > 0) {
			const index = stack.pop() as number;
			const bx = index % blockW;
			const by = (index - bx) / blockW;

			minBx = Math.min(minBx, bx);
			maxBx = Math.max(maxBx, bx);
			minBy = Math.min(minBy, by);
			maxBy = Math.max(maxBy, by);

			const neighbours = [
				bx + 1 < blockW ? index + 1 : -1,
				bx > 0 ? index - 1 : -1,
				by + 1 < blockH ? index + blockW : -1,
				by > 0 ? index - blockW : -1,
			];
			for (const next of neighbours) {
				if (next < 0 || changed[next] !== 1 || visited[next] === 1) continue;
				visited[next] = 1;
				stack.push(next);
			}
		}

		const rect = Rectangle.fromEdges(
			minBx * BLOCK_SIZE,
			minBy * BLOCK_SIZE,
			Math.min((maxBx + 1) * BLOCK_SIZE, width),
			Math.min((maxBy + 1) * BLOCK_SIZE, height),
		);
		if (rect.area >= minArea) areas.push(rect);
	}

	return areas;
}
