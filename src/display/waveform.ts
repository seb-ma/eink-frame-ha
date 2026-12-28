/**
 * Choice of the waveform of a refresh, and packing of the pixels for it.
 *
 * Waveforms trade speed and flash against quality: GC16 is the clearest and
 * flashes, DU4 is fast and silent but only has four tones and ghosts. The rules
 * here decide, for each zone, the cheapest waveform that does not leave residue.
 * @packageDocumentation
 */
import { Buffer } from "node:buffer";
import { WAVEFORM } from "../panel/it8951Types.ts";
import type { Rectangle } from "../util/geometry.ts";
import { FULL_SCREEN_RATIO } from "./zonePlanner.ts";

/** Share of the panel above which a non-DU4 zone gets GC16 instead of GL16. */
const GRAY_GC16_RATIO = 0.6;

/** Refreshes of a zone between two GC16 residue cleanups. */
const ZONE_CLEANUP_EVERY = 20;

/**
 * Share of a zone going from ink to paper above which the zone gets GC16.
 *
 * DU4 and GL16 have no clearing phase: a pixel driven from black to white only
 * reaches dark grey, so the stroke of the previous digit stays readable under the
 * new one and every refresh adds another ghost - the "superimposed minutes"
 * artefact. GC16 is the only waveform that drives a vacated pixel to white first,
 * and on a single digit cell the flash it costs is invisible.
 *
 * Set to 1 to keep DU4 even when erasing: no flash at all, permanent ghosting.
 */
const ZONE_WHITEN_MAX = 0.01;

/** Whitened pixels below which a refresh is anti-aliasing jitter, not an erase. */
const ZONE_WHITEN_MIN_PX = 8;

/** Zones whose refresh counter is remembered; the table is cleared beyond that. */
const MAX_TRACKED_ZONES = 256;

/** Pixel packing sent to the controller. */
export type Packing = "bpp2" | "bpp4";

/** What the selector needs to know about a refresh. */
export interface RefreshInfo {
	/** The zone, in panel coordinates: it is the key of its refresh counter. */
	area: Rectangle;
	/** Area of the whole panel, in pixels. */
	panelPixels: number;
	/** Whether four tones are enough for this zone. */
	fitsDu4: boolean;
	/** Pixels this refresh turns from ink into paper. */
	whitened: number;
}

/** Picks the waveform of each refresh, remembering how often each zone was refreshed. */
export class WaveformSelector {
	private readonly refreshes = new Map<string, number>();

	/**
	 * Chooses the waveform of a zone.
	 *
	 * A refresh that erases ink gets GC16: it is the only waveform that drives the
	 * vacated pixels to white, and without it the previous content stays visible
	 * under the new one - the panel accumulates every past digit. A refresh that
	 * only darkens pixels keeps a direct-update waveform, which is invisible and
	 * fast. The flash of GC16 is confined to this one cell.
	 */
	public choose({ area, panelPixels, fitsDu4, whitened }: RefreshInfo): WAVEFORM {
		const pixels = area.area;
		const limit = panelPixels > 0 ? panelPixels : pixels;

		if (pixels >= limit * FULL_SCREEN_RATIO) return WAVEFORM.GC16;

		const key = area.key;
		const count = (this.refreshes.get(key) ?? 0) + 1;
		if (this.refreshes.size > MAX_TRACKED_ZONES) this.refreshes.clear();
		this.refreshes.set(key, count);

		// Erasing ink: nothing but a clearing waveform, here and now. Deferring it to
		// the periodic cleanup is what left the old minutes on screen.
		if (whitened >= Math.max(ZONE_WHITEN_MIN_PX, pixels * ZONE_WHITEN_MAX)) {
			this.refreshes.set(key, 0);
			return WAVEFORM.GC16;
		}

		// DU4 and GL16 never rewrite the pixels they vacate: after a while the zone
		// holds the residue of every frame it went through. One GC16 every
		// ZONE_CLEANUP_EVERY refreshes clears it off-screen of the eye.
		if (count % ZONE_CLEANUP_EVERY === 0) return WAVEFORM.GC16;

		if (fitsDu4) return WAVEFORM.DU4;
		return pixels >= limit * GRAY_GC16_RATIO ? WAVEFORM.GC16 : WAVEFORM.GL16;
	}

	/** Forgets every counter, e.g. when the page changes. */
	public reset(): void {
		this.refreshes.clear();
	}
}

/** The packing a waveform reads: GC16/GL16 read 16 levels, DU4 only 4. */
export const packingFor = (mode: WAVEFORM): Packing => (mode === WAVEFORM.DU4 ? "bpp2" : "bpp4");

/**
 * Packs a raw 8-bit grayscale buffer into the format the chosen waveform
 * expects: 2 bits per pixel for DU4, 4 bits per pixel for GC16/GL16.
 *
 * The IT8951 stores the leftmost pixel of a 16-bit word in its lowest bits while
 * the transfer is little-endian, so the *high* byte of each word has to go out
 * first. At 2 bpp a word holds 8 pixels, so the same swap applies to its two halves.
 * @param buffer Raw 8-bit grayscale buffer; its length is a multiple of 8 for "bpp2", of 4 for "bpp4".
 * @param bpp Target packing.
 */
export function packPixels(buffer: Buffer, bpp: Packing): Buffer {
	const len = buffer.length;

	if (bpp === "bpp2") {
		// A word is 8 pixels: the length must allow whole words, otherwise the
		// last pixel group of the stream is straddled (see ALIGN_X).
		if (len % 8 !== 0) {
			throw new Error(`bpp2 packing needs a pixel count multiple of 8, got ${len}`);
		}

		// Nearest of the four tones, i.e. thresholds at 42.5 / 127.5 / 212.5.
		const tone = (index: number) => Math.min(3, Math.round(buffer[index] / 85));
		// Four pixels per byte, leftmost in the lowest bits.
		const pack = (index: number) =>
			tone(index) | (tone(index + 1) << 2) | (tone(index + 2) << 4) | (tone(index + 3) << 6);

		const packed = Buffer.allocUnsafe(len >> 2);
		for (let i = 0, j = 0; i < len; i += 8, j += 2) {
			packed[j] = pack(i + 4); // high byte of the word: pixels 4-7
			packed[j + 1] = pack(i); // low byte: pixels 0-3
		}
		return packed;
	}

	const packed = Buffer.allocUnsafe(len >> 1);
	for (let i = 0, j = 0; i < len; i += 4, j += 2) {
		packed[j] = (buffer[i + 3] & 0xf0) | (buffer[i + 2] >> 4);
		packed[j + 1] = (buffer[i + 1] & 0xf0) | (buffer[i] >> 4);
	}
	return packed;
}
