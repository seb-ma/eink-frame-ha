/**
 * Decides which rectangles of the panel get refreshed.
 *
 * A refresh costs a fixed ~0.5 s whatever its surface (the waveform has a fixed
 * number of frames), so the changed blocks found by `frameAnalysis` are grouped
 * into a handful of zones: close zones are merged, nested ones dropped, and when
 * too much of the panel changes one full-screen refresh replaces them all.
 * @packageDocumentation
 */
import { alignDown, alignUp, Rectangle } from "../util/geometry.ts";
import { areaFitsDu4, BLOCK_SIZE, changedAreas, type FrameDiff } from "./frameAnalysis.ts";

/** Zones kept before the closest pairs are merged regardless of class. */
export const MAX_AREAS = 6;

/** Gap under which two zones of the same class are merged. */
export const MERGE_GAP = 80;

/** Share of the panel above which one full-screen refresh is cheaper than N. */
export const FULL_SCREEN_RATIO = 0.5;

/**
 * Margin added around every zone, in pixels.
 *
 * The anti-aliased fringe of an old glyph stays under the change threshold, so it
 * is not part of the diff box; without the margin it is never repainted and remains
 * on the panel as the outline of a value that no longer exists.
 */
export const ZONE_MARGIN = 8;

/**
 * Horizontal granularity of a partial update, in pixels.
 *
 * The image is streamed as bytes right before LD_IMG_END, which is issued as a
 * 16-bit word: every row must hold an even number of bytes. At 2 bits per pixel
 * (DU4) one byte holds 4 pixels, so a row needs a width multiple of 8.
 */
export const ALIGN_X = 8;

/** Tells whether a zone can be drawn with the four DU4 tones: two zones of different classes are not merged. */
export type ZoneClassifier = (area: Rectangle) => boolean;

/**
 * Memoizes {@link areaFitsDu4} for one frame.
 *
 * Merging walks the same rectangles over and over; without this cache the
 * classification alone cost 3.2 s of a 90 s cycle.
 */
export function makeClassifier(diff: FrameDiff): ZoneClassifier {
	const cache = new Map<string, boolean>();

	return (area) => {
		const cached = cache.get(area.key);
		if (cached !== undefined) return cached;

		const value = areaFitsDu4(area, diff);
		if (cache.size > 512) cache.clear();
		cache.set(area.key, value);
		return value;
	};
}

/**
 * Iteratively merges rectangles that are close enough and of the same class.
 *
 * The input is sorted by top edge and merged in place (the array is mutated).
 * @param areas Rectangles to merge.
 * @param maxGap Maximum horizontal or vertical gap allowed for merging.
 * @param sameClass Tells whether a zone fits the four DU4 tones. Zones of different classes are never merged.
 */
export function mergeAreas(areas: Rectangle[], maxGap = MERGE_GAP, sameClass?: ZoneClassifier): Rectangle[] {
	areas.sort((a, b) => a.top - b.top);

	while (mergeOnePair(areas, maxGap, sameClass)) {
		// Each pass merges at most one pair, until none is left.
	}

	return areas;
}

/**
 * Merges the first pair of rectangles that are close enough and of the same class.
 * @returns True if a merge occurred.
 */
function mergeOnePair(areas: Rectangle[], maxGap: number, sameClass?: ZoneClassifier): boolean {
	for (let i = 0; i < areas.length; i++) {
		for (let j = i + 1; j < areas.length; j++) {
			const a = areas[i];
			const b = areas[j];

			// Sorted by top edge: every following rectangle is at least as far.
			if (b.top - a.bottom > maxGap) break;

			if (a.horizontalGapTo(b) > maxGap || a.verticalGapTo(b) > maxGap) continue;

			// Merging a four-tone zone into a sixteen-tone one would cost it its
			// DU4 and make it flash on every cycle.
			if (sameClass && sameClass(a) !== sameClass(b)) continue;

			areas[i] = a.union(b);
			areas.splice(j, 1);
			return true;
		}
	}

	return false;
}

/**
 * Closest pair of rectangles, as indexes `[i, j]` with `i < j`; the first one wins on ties.
 * @param accept Restricts the candidates to the pairs it accepts.
 * @returns The pair, or undefined when no pair is accepted.
 */
function closestPair(
	areas: Rectangle[],
	accept?: (a: Rectangle, b: Rectangle) => boolean,
): [number, number] | undefined {
	let best: [number, number] | undefined;
	let bestDistance = Number.POSITIVE_INFINITY;

	for (let i = 0; i < areas.length; i++) {
		for (let j = i + 1; j < areas.length; j++) {
			if (accept && !accept(areas[i], areas[j])) continue;
			const distance = areas[i].distanceTo(areas[j]);
			if (distance < bestDistance) {
				bestDistance = distance;
				best = [i, j];
			}
		}
	}

	return best;
}

/**
 * Caps the number of zones by merging the closest pairs, in place.
 *
 * Same-class pairs are merged first, so a clock keeps its DU4 instead of being
 * folded into the map; only when none is left does the closest pair overall go,
 * rather than exceeding the budget.
 * @param areas Zones to reduce.
 * @param maxAreas Number of zones to keep.
 * @param sameClass Tells whether a zone fits the four DU4 tones.
 */
export function reduceAreas(areas: Rectangle[], maxAreas = MAX_AREAS, sameClass?: ZoneClassifier): Rectangle[] {
	while (areas.length > maxAreas) {
		const sameClassPair = sameClass ? closestPair(areas, (a, b) => sameClass(a) === sameClass(b)) : undefined;
		const [i, j] = sameClassPair ?? (closestPair(areas) as [number, number]);

		areas[i] = areas[i].union(areas[j]);
		areas.splice(j, 1);
	}

	return areas;
}

/**
 * Removes rectangles fully covered by another one.
 *
 * The bounding-box merge produces nested zones: the log showed an 8x12 at
 * +1272+184 inside the 432x388 at +1256+160. Painting the small one cost a whole
 * waveform for pixels that were already correct, and its clearing phase flashed
 * in the middle of the larger zone.
 */
export function dropContained(areas: Rectangle[]): Rectangle[] {
	return areas.filter(
		(a, index) =>
			!areas.some((b, other) => {
				if (other === index || !b.contains(a)) return false;
				// Identical rectangles: keep the first one only.
				return b.area !== a.area || other < index;
			}),
	);
}

/**
 * Zones to refresh for a frame that differs from the previous one.
 *
 * @param diff Analysis of the new frame against the previous one.
 * @param classifier Tells whether a zone fits the four DU4 tones.
 * @returns Zones in panel coordinates, not yet padded nor aligned (see {@link padAndAlign}).
 */
export function planZones(diff: FrameDiff, classifier: ZoneClassifier): Rectangle[] {
	let areas = changedAreas(diff);
	// Class is part of the merge rule: a four-tone clock merged with a
	// sixteen-tone map would lose its DU4 and flash on every cycle.
	areas = mergeAreas(areas, MERGE_GAP, classifier);
	areas = reduceAreas(areas, MAX_AREAS, classifier);
	return dropContained(areas);
}

/** Pixels covered by `areas`, overlaps counted twice. */
export function totalArea(areas: Rectangle[]): number {
	return areas.reduce((sum, area) => sum + area.area, 0);
}

/**
 * Prepares a zone for the panel: adds the safety margin, then snaps it to what
 * the controller can address.
 *
 * Left and right edges are multiples of {@link ALIGN_X} (a row must be a whole
 * number of words), top and bottom of the block size. A zone that is not
 * aligned is drawn sheared.
 * @param area Zone to prepare.
 * @param width Panel width.
 * @param height Panel height.
 * @returns The padded and aligned zone; empty when nothing addressable is left.
 */
export function padAndAlign(area: Rectangle, width: number, height: number): Rectangle {
	// The last columns of a panel whose width is not a multiple of ALIGN_X cannot be addressed.
	const maxRight = width - (width % ALIGN_X);

	const left = alignDown(Math.max(0, area.left - ZONE_MARGIN), ALIGN_X);
	const top = alignDown(Math.max(0, area.top - ZONE_MARGIN), BLOCK_SIZE);
	const right = alignUp(Math.min(width, area.right + ZONE_MARGIN), ALIGN_X, maxRight);
	const bottom = alignUp(Math.min(height, area.bottom + ZONE_MARGIN), BLOCK_SIZE, height);

	return Rectangle.fromEdges(left, top, right, bottom);
}
