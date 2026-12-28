/**
 * Fast zones: the few small regions (a clock digit, a counter...) that are polled
 * between two full captures.
 *
 * A full capture takes ~70 s on this board, so without this a clock would only be
 * redrawn every couple of minutes. A clipped capture of a 48x64 zone costs a
 * fraction of that. This class keeps the bookkeeping; the renderer does the
 * capturing and the painting.
 * @packageDocumentation
 */
import type { Rectangle } from "../util/geometry.ts";
import { bufferDiffers, type Grayscale } from "./frameAnalysis.ts";
import { extractArea } from "./frameBuffer.ts";
import { padAndAlign } from "./zonePlanner.ts";

/**
 * Refreshes of one zone inside this window are not the clearest possible thing.
 *
 * Between two full captures the small zones are polled twice a cycle; the same
 * 16x20 clock digit was therefore painted twice within 300 ms, each paint
 * flashing, which reads on the panel as "drawn, then erased".
 */
const MIN_INTERVAL_MS = 3_000;

/** Area under which a zone is anti-aliasing noise, not something to poll. */
const MIN_AREA = 400;

/** Share of the panel under which a zone is polled between two full frames. */
const MAX_RATIO = 0.02;

/** Number of zones polled between two full frames. */
const MAX_ZONES = 2;

/** Verdict on a fresh crop of a fast zone. */
export type CropVerdict =
	/** Same as what the panel shows. */
	| { kind: "unchanged" }
	/** Differs, but not yet seen twice in a row: it may be a frame caught mid-transition. */
	| { kind: "unconfirmed" }
	/** Differs, and the previous poll saw the same thing: safe to paint. `previous` is what the panel shows now. */
	| { kind: "confirmed"; previous: Grayscale | undefined };

/** The zones polled between two full captures, and what is known about each. */
export class FastZones {
	private current: Rectangle[] = [];
	/** Last crop known to be on the panel, per zone. */
	private readonly shown = new Map<string, Grayscale>();
	/** Crops waiting for their confirmation, so a mid-transition frame is never painted. */
	private readonly pending = new Map<string, Grayscale>();
	/** Last paint of each zone, to stop painting it twice in a row. */
	private readonly paintedAt = new Map<string, number>();

	/** The zones to poll, in panel coordinates. */
	public get zones(): readonly Rectangle[] {
		return this.current;
	}

	/** Tells whether there is nothing to poll. */
	public get isEmpty(): boolean {
		return this.current.length === 0;
	}

	/** Forgets every zone and everything known about them. */
	public reset(): void {
		this.current = [];
		this.clearCrops();
		this.paintedAt.clear();
	}

	private clearCrops(): void {
		this.shown.clear();
		this.pending.clear();
	}

	/**
	 * Picks the zones to poll among those a full cycle just drew.
	 *
	 * Sticky: a cycle that found nothing small keeps the previous selection, so
	 * the clock is not forgotten the minute it happens to be unchanged. A zone
	 * under {@link MIN_AREA} is anti-aliasing noise: polling it repainted a 16x16
	 * patch every 5 s for a change nobody can see.
	 * @param drawn Zones drawn by the cycle (already padded and aligned).
	 * @param panelWidth Panel width.
	 * @param panelHeight Panel height.
	 */
	public select(drawn: Rectangle[], panelWidth: number, panelHeight: number): void {
		const limit = panelWidth * panelHeight * MAX_RATIO;
		const candidates = drawn
			.filter((area) => area.area >= MIN_AREA && area.area <= limit)
			.sort((a, b) => a.area - b.area)
			.slice(0, MAX_ZONES);

		if (candidates.length === 0) return;

		// Padded once more: the fringe of a glyph that grows (9 -> 10) must be inside.
		const zones = candidates
			.map((area) => padAndAlign(area, panelWidth, panelHeight))
			.filter((zone) => zone.width > 0 && zone.height > 0);

		if (zones.length === 0) return;
		if (zones.map((zone) => zone.key).join("|") === this.current.map((zone) => zone.key).join("|")) return;

		this.current = zones;
		this.clearCrops();
		this.paintedAt.clear();
	}

	/**
	 * Stores, for each fast zone, the crop the panel now shows.
	 *
	 * Read from the baseline, not from the frame in flight: a fast paint right
	 * after a partial cycle would otherwise compare the next clip against a frame
	 * the panel never displayed.
	 * @param baseline What the panel shows, undefined when unknown.
	 * @param width Frame width.
	 * @param height Frame height.
	 */
	public syncFromBaseline(baseline: Grayscale | undefined, width: number, height: number): void {
		this.clearCrops();

		if (!baseline || baseline.length !== width * height) return;

		for (const zone of this.current) {
			const crop = extractArea(baseline, width, height, zone);
			if (crop.length > 0) this.shown.set(zone.key, crop);
		}
	}

	/**
	 * Tells whether a zone was painted so recently that painting it again would
	 * flash twice for one changed digit. The change is picked up by a later tick.
	 */
	public isThrottled(zone: Rectangle, now: number): boolean {
		return now - (this.paintedAt.get(zone.key) ?? 0) < MIN_INTERVAL_MS;
	}

	/**
	 * Compares a fresh crop with what the panel shows.
	 *
	 * A cross-fade caught mid-transition contains *both* the old and the new
	 * digit. Painted once, the panel keeps them superimposed for a whole minute.
	 * Only a frame the previous poll already saw is painted.
	 * @param zone Polled zone.
	 * @param crop Fresh crop of the zone.
	 */
	public judge(zone: Rectangle, crop: Grayscale): CropVerdict {
		const key = zone.key;
		const previous = this.shown.get(key);

		// Nothing moved: drop any half-confirmed candidate, it was a one-off.
		if (previous && previous.length === crop.length && !bufferDiffers(previous, crop)) {
			this.pending.delete(key);
			return { kind: "unchanged" };
		}

		const candidate = this.pending.get(key);
		const confirmed = candidate !== undefined && candidate.length === crop.length && !bufferDiffers(candidate, crop);
		this.pending.set(key, crop);

		return confirmed ? { kind: "confirmed", previous } : { kind: "unconfirmed" };
	}

	/** Records that `crop` is now on the panel for `zone`. */
	public markPainted(zone: Rectangle, crop: Grayscale, now: number): void {
		this.shown.set(zone.key, crop);
		this.pending.delete(zone.key);
		this.paintedAt.set(zone.key, now);
	}

	/** Forgets a zone's crops after a paint that did not reach the panel, so the next tick starts clean. */
	public forget(zone: Rectangle): void {
		this.shown.delete(zone.key);
		this.pending.delete(zone.key);
	}
}
