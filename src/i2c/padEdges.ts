/**
 * Turns the successive touch masks of the controller into "pad pressed" events.
 * @packageDocumentation
 */

/** Number of pads a touch controller offers. */
export const PAD_COUNT = 12;

/**
 * Pad wired to each AT42QT2120 channel on the board of `hardware/` (index =
 * channel). Pads keep the numbers of the former eInkFrame board, so that a turn
 * button at a given place of the frame still shows the same dashboard: the
 * terminals J3 to J6 hold pads 0-2, 3-5, 6-8 and 9-11.
 */
export const AT42_CHANNEL_PADS: readonly number[] = [7, 6, 8, 5, 4, 3, 2, 1, 0, 9, 10, 11];

/** @returns The mask of the pads, from the mask of the channels of the AT42QT2120. */
export function at42PadMask(channelMask: number): number {
	let mask = 0;
	AT42_CHANNEL_PADS.forEach((pad, channel) => {
		if (channelMask & (1 << channel)) mask |= 1 << pad;
	});
	return mask;
}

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
