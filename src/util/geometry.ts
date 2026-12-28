/**
 * Rectangles and alignment helpers, used throughout the project to describe
 * screen areas and update regions. Coordinates are in pixels, origin top-left.
 * @packageDocumentation
 */

/** An immutable rectangle. Operations return new rectangles. */
export class Rectangle {
	public readonly x: number;
	public readonly y: number;
	public readonly width: number;
	public readonly height: number;

	/**
	 * @param x Left coordinate.
	 * @param y Top coordinate.
	 * @param width Width in pixels.
	 * @param height Height in pixels.
	 */
	public constructor(x = 0, y = 0, width = 0, height = 0) {
		this.x = x;
		this.y = y;
		this.width = width;
		this.height = height;
	}

	/** Builds a rectangle from its four edges. */
	public static fromEdges(left: number, top: number, right: number, bottom: number): Rectangle {
		return new Rectangle(left, top, right - left, bottom - top);
	}

	/** Left edge (alias of `x`). */
	public get left(): number {
		return this.x;
	}

	/** Top edge (alias of `y`). */
	public get top(): number {
		return this.y;
	}

	/** Right edge, exclusive. */
	public get right(): number {
		return this.x + this.width;
	}

	/** Bottom edge, exclusive. */
	public get bottom(): number {
		return this.y + this.height;
	}

	/** Surface in pixels. */
	public get area(): number {
		return this.width * this.height;
	}

	/** Smallest rectangle containing both this one and `other`. */
	public union(other: Rectangle): Rectangle {
		return Rectangle.fromEdges(
			Math.min(this.left, other.left),
			Math.min(this.top, other.top),
			Math.max(this.right, other.right),
			Math.max(this.bottom, other.bottom),
		);
	}

	/** Tells whether `other` lies entirely inside this rectangle (touching edges count). */
	public contains(other: Rectangle): boolean {
		return other.left >= this.left && other.top >= this.top && other.right <= this.right && other.bottom <= this.bottom;
	}

	/**
	 * Manhattan distance between the closest edges of two rectangles (0 when they
	 * touch or overlap).
	 */
	public distanceTo(other: Rectangle): number {
		return this.horizontalGapTo(other) + this.verticalGapTo(other);
	}

	/** Empty space between the two rectangles on the X axis (0 when their columns overlap). */
	public horizontalGapTo(other: Rectangle): number {
		return Math.max(0, this.left - other.right, other.left - this.right);
	}

	/** Empty space between the two rectangles on the Y axis (0 when their rows overlap). */
	public verticalGapTo(other: Rectangle): number {
		return Math.max(0, this.top - other.bottom, other.top - this.bottom);
	}

	/** Same coordinates and size. */
	public equals(other: Rectangle): boolean {
		return this.x === other.x && this.y === other.y && this.width === other.width && this.height === other.height;
	}

	/** Stable text key, for maps and comparisons. */
	public get key(): string {
		return `${this.x},${this.y},${this.width},${this.height}`;
	}

	/** Compact text form for logs: `<width>x<height>+<left>+<top>`. */
	public toString(): string {
		return `${this.width}x${this.height}+${this.left}+${this.top}`;
	}
}

/** Rounds `value` down to a multiple of `unit`, never below 0. */
export const alignDown = (value: number, unit: number): number => Math.max(0, value - (value % unit));

/** Rounds `value` up to a multiple of `unit`, never above `limit`. */
export const alignUp = (value: number, unit: number, limit: number): number =>
	Math.min(limit, value % unit === 0 ? value : value + unit - (value % unit));
