/**
 * Types shared by the display modules.
 * @packageDocumentation
 */

/** What to show on the panel: a Home Assistant dashboard and how to present it. */
export interface DashboardView {
	/** Path of the dashboard in Home Assistant, e.g. `/dashboard-cadre/eink`. */
	path: string;
	/** Name shown while the dashboard is loading. */
	label?: string;
	/** Language of the frontend; unset to leave it as is. */
	lang?: string;
	/** CSS zoom factor. */
	zoom?: number;
	/** Home Assistant theme; unset to leave it as is. */
	theme?: string;
}
