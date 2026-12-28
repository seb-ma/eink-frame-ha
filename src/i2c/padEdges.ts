/**
 * Turns the successive touch masks of the MPR121 into "pad pressed" events.
 * @packageDocumentation
 */

/** Number of pads the MPR121 offers. */
export const PAD_COUNT = 12;

/** Detects the pads that went from released to touched between two samples. */
export class PadEdgeDetector {
	private lastMask = 0;

	/**
	 * Records a new sample.
	 * @param mask Bit n set = pad n touched.
	 * @returns The pads touched in this sample but not in the previous one, in ascending order.
	 */
	public update(mask: number): number[] {
		const pressedMask = mask & ~this.lastMask & ((1 << PAD_COUNT) - 1);
		this.lastMask = mask;

		const pressed: number[] = [];
		for (let pad = 0; pad < PAD_COUNT; pad++) {
			if (pressedMask & (1 << pad)) pressed.push(pad);
		}
		return pressed;
	}

	/** Forgets the previous sample, e.g. after the device was re-initialized. */
	public reset(): void {
		this.lastMask = 0;
	}
}
