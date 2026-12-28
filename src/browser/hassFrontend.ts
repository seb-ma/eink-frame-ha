/**
 * Knowledge of the Home Assistant frontend: what it stores, and how to ask the
 * page whether it is ready.
 *
 * The functions of this file are evaluated *inside* the page: Puppeteer
 * serialises them, so they must not reference anything from this module's scope.
 * Declaring them at module level keeps them type-checkable and reusable by
 * `waitUntil()` and `page.evaluate()`. They walk the frontend's shadow DOM, which
 * is not a public API: this is the file to adjust when a Home Assistant update
 * moves things around.
 * @packageDocumentation
 */

/**
 * Default values injected into Home Assistant localStorage so the frontend
 * starts with the expected state (hidden sidebar, light theme).
 */
export const HASS_LOCAL_STORAGE_DEFAULTS = {
	dockedSidebar: `"always_hidden"`,
	selectedTheme: `{"dark": false}`,
};

// biome-ignore-start lint/style/useNamingConvention: keys expected by Home Assistant localStorage
/** Shape of the Home Assistant token object stored in localStorage (`hassTokens`). */
export interface HassTokenPayload {
	access_token: string;
	token_type: string;
	expires_in: number;
	hassUrl: string;
	clientId: string;
	expires: number;
	refresh_token: string;
}
// biome-ignore-end lint/style/useNamingConvention: keys expected by Home Assistant localStorage

/**
 * Layout fingerprint of the Lovelace view, evaluated in the page.
 * @returns "<view scroll height>:<document scroll height>", "0:0" while the
 *          view is not mounted yet.
 */
export function layoutSignature(): string {
	const panel = document
		.querySelector("home-assistant")
		?.shadowRoot?.querySelector("home-assistant-main")
		?.shadowRoot?.querySelector("partial-panel-resolver")
		?.querySelector("ha-panel-lovelace");
	const view = panel?.shadowRoot?.querySelector("hui-root")?.shadowRoot?.querySelector("hui-view") as
		| HTMLElement
		| null
		| undefined;
	return `${view?.scrollHeight ?? 0}:${document.documentElement.scrollHeight}`;
}

/** @returns True once the Lovelace header is mounted. */
export function headerPresent(): boolean {
	return !!document
		.querySelector("home-assistant")
		?.shadowRoot?.querySelector("home-assistant-main")
		?.shadowRoot?.querySelector("partial-panel-resolver")
		?.querySelector("ha-panel-lovelace")
		?.shadowRoot?.querySelector("hui-root")
		?.shadowRoot?.querySelector(".header");
}

/**
 * Height of the Lovelace header, evaluated in the page.
 * @returns The header's height in CSS pixels times the body zoom, 0 without header.
 */
export function headerHeightPx(): number {
	const zoom = Number(document.body?.style?.zoom) || 1;
	const header = document
		.querySelector("home-assistant")
		?.shadowRoot?.querySelector("home-assistant-main")
		?.shadowRoot?.querySelector("partial-panel-resolver")
		?.querySelector("ha-panel-lovelace")
		?.shadowRoot?.querySelector("hui-root")
		?.shadowRoot?.querySelector(".header");
	return zoom * ((header as HTMLElement | null | undefined)?.clientHeight ?? 0);
}

/**
 * @returns True once <home-assistant> is defined and has rendered its shadow
 *          tree. Mere presence in the DOM is not enough: that element is written
 *          by index.html before the 10 MB bundle has even been compiled.
 */
export function rootUpgraded(): boolean {
	const root = document.querySelector("home-assistant");
	return !!root && !!root.shadowRoot;
}

/** @returns True once the router has finished resolving the target panel. */
export function navigationSettled(): boolean {
	type Loadable = Element & { _loading?: boolean };
	const panelResolver = document
		.querySelector("home-assistant")
		?.shadowRoot?.querySelector("home-assistant-main")
		?.shadowRoot?.querySelector("partial-panel-resolver") as Loadable | null | undefined;
	if (!panelResolver || panelResolver._loading) return false;
	const panel = panelResolver.children[0] as Loadable | undefined;
	if (!panel) return false;
	return !("_loading" in panel && panel._loading);
}

/** Describes the tab, for the log line that accompanies an init failure. Evaluated in the page. */
export function describePage(): Record<string, unknown> {
	const root = document.querySelector("home-assistant");
	return {
		ready: document.readyState,
		url: location.href,
		root: Boolean(root),
		upgraded: Boolean(root?.shadowRoot),
		cards: document.querySelectorAll("hui-card").length,
		nodes: document.querySelectorAll("*").length,
	};
}

/** Clicks the action of the toast Home Assistant may show on load, if any. Evaluated in the page. */
export function dismissToast(): void {
	const action = document
		.querySelector("home-assistant")
		?.shadowRoot?.querySelector("notification-manager")
		?.shadowRoot?.querySelector("ha-toast *[slot=action]") as HTMLElement | null | undefined;
	action?.click();
}

/** Sets the CSS zoom of the page. Evaluated in the page. */
export function setZoom(zoomLevel: number): void {
	document.body.style.zoom = String(zoomLevel);
}

/** Navigates the single-page app to `path` without reloading it. Evaluated in the page. */
export function routeTo(path: string): void {
	history.replaceState(history.state?.root ? { root: true } : null, "", path);
	window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: true } }));
}

/** Asks the frontend to switch language, through its public event. Evaluated in the page. */
export function requestLanguage(language: string): void {
	document
		.querySelector("home-assistant")
		?.dispatchEvent(new CustomEvent("hass-language-select", { detail: language }));
}

/** Asks the frontend to switch theme, through its public event. Evaluated in the page. */
export function requestTheme(themeConfig: { theme: string }): void {
	document.querySelector("home-assistant")?.dispatchEvent(new CustomEvent("settheme", { detail: themeConfig }));
}

/** @returns True once the frontend has applied a language (it writes <html lang>). Evaluated in the page. */
export function languageApplied(expected?: string): boolean {
	return expected === undefined ? document.documentElement.lang !== "" : document.documentElement.lang === expected;
}
