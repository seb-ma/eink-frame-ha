/**
 * The "loading" banner shown as soon as a pad is pressed.
 *
 * Switching dashboard takes several seconds on this board. The banner tells that
 * the press was taken into account, without showing outdated data meanwhile.
 * @packageDocumentation
 */
import type { Buffer } from "node:buffer";
import sharp from "sharp";
import { Rectangle } from "../util/geometry.ts";
import { ALIGN_X } from "./zonePlanner.ts";

/** Size of the banner, in panel pixels. */
const BANNER_WIDTH = 1200;
const BANNER_HEIGHT = 144;

/** A banner ready to be sent to the panel. */
export interface Banner {
	area: Rectangle;
	/** Raw 8-bit grayscale pixels of the area. */
	pixels: Buffer;
}

const escapeXml = (text: string): string =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * Draws the banner, centered at the top of the screen.
 * @param label Name of the dashboard being loaded.
 * @param screenWidth Width of the panel.
 * @param screenHeight Height of the panel.
 */
export async function renderBanner(label: string, screenWidth: number, screenHeight: number): Promise<Banner> {
	const width = Math.floor(Math.min(BANNER_WIDTH, screenWidth) / ALIGN_X) * ALIGN_X;
	const height = Math.min(BANNER_HEIGHT, screenHeight);
	const left = Math.floor((screenWidth - width) / 2 / ALIGN_X) * ALIGN_X;

	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
<rect width="100%" height="100%" fill="black"/>
<text x="50%" y="50%" dy="0.35em" text-anchor="middle" font-family="sans-serif" font-weight="bold"
 font-size="${Math.round(height * 0.45)}" fill="white">Chargement : ${escapeXml(label)}…</text>
</svg>`;

	const pixels = await sharp(new TextEncoder().encode(svg)).flatten().toColourspace("b-w").raw().toBuffer();
	return { area: new Rectangle(left, 0, width, height), pixels };
}
