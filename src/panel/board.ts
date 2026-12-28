type CreateUnion<Max extends number, Accumulator extends number[] = []> = Accumulator["length"] extends Max
	? Accumulator[number]
	: CreateUnion<Max, [...Accumulator, Accumulator["length"]]>;
type IntRange<Min extends number, Max extends number> = Exclude<CreateUnion<Max>, CreateUnion<Min>>;

/**
 * Possible pin (Raspberry)
 *
 * @enum {number}
 */
export type Pin = IntRange<1, 40>;

/**
 * Possible pin values
 *
 * @enum {number}
 */
export enum PinValue {
	/**
	 * Pin low, i.e. no voltage.
	 */
	Low = 0,
	/**
	 * Pin high, i.e. 3.3v on specified pin.
	 */
	High = 1,
}
