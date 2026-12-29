/**
 * Application configuration, read from `config.json` at the root of the project.
 *
 * The file is validated once, at startup: a typo then fails with a message naming
 * the offending key instead of surfacing minutes later, deep inside a render cycle.
 * Secrets (the Home Assistant token) live in this file, which is not versioned.
 * @packageDocumentation
 */
import { fileURLToPath } from "node:url";

/** Root of the project: the directory holding `config.json`, `build/`, `data/`. */
export const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Capacitive touch pads (MPR121 or AT42QT2120) used to switch dashboard. */
export interface TouchPadConfig {
	/** Whether the pads are used at all. */
	enabled: boolean;
	/** I2C address of the MPR121. */
	address: number;
	/** Deviation from the baseline above which a pad counts as touched. */
	touchThreshold: number;
	/** Deviation from the baseline under which a pad counts as released. */
	releaseThreshold: number;
	/** AT42QT2120 only: counts above the reference for a pad to be touched, 1 to 255. */
	keyThreshold?: number;
}

/** Environmental sensor (BME680 or BME688 + Bosch BSEC). */
export interface Bme680Config {
	/** Whether the sensor is used at all. */
	enabled: boolean;
	/** I2C address: 0x76 or 0x77. */
	address: number;
	/** Self-heating compensation, in degrees Celsius. */
	temperatureOffset: number;
	/** BSEC sensor configuration (copied next to the addon by the build). */
	configFile: string;
	/** Where BSEC persists what it learned about the air (calibration takes days). */
	stateFile: string;
	/** Same as `configFile`, for a BME688. */
	bme688ConfigFile?: string;
	/** Same as `stateFile`, for a BME688. */
	bme688StateFile?: string;
}

/** Validated content of `config.json`. */
export interface AppConfig {
	/** Run without hardware: no panel, no I2C, areas are written as PNG files in /tmp. */
	mock: boolean;
	/** VCOM voltage of the e-ink panel, as printed on its flat cable (in mV, positive). */
	vcomEink: number;
	/** Seconds between two requests to refresh the dashboard. */
	delayInSec: number;
	/** Seconds between two full captures of the dashboard (small zones may be polled in between). */
	fullRefreshIntervalSec: number;
	/** Base URL of Home Assistant. */
	homeAssistantUrl: string;
	/** Long-lived access token of Home Assistant. */
	homeAssistantToken: string;
	/** Dashboards, in the order of the touch pads (pad 0 shows the first one). */
	dashboardPaths: string[];
	/** Names of the dashboards, in the order of `dashboardPaths`, shown while one is loading. */
	dashboardNames: string[];
	/** Language of the Home Assistant frontend ("" = leave as is). */
	lang: string;
	/** Home Assistant theme ("" = leave as is). */
	theme: string;
	/** CSS zoom applied to the dashboard. */
	zoom: number;
	/** TCP port of the HTTP API serving the sensor values. */
	serverPort: number;
	touchPad: TouchPadConfig;
	bme680: Bme680Config;
}

type RawConfig = Record<string, unknown>;

/** Reads a string, with a default when the key is absent. */
function readString(raw: RawConfig, key: string, fallback?: string): string {
	const value = raw[key];
	if (value === undefined && fallback !== undefined) return fallback;
	if (typeof value !== "string") throw new Error(`config.json: "${key}" must be a string`);
	return value;
}

/** Reads a finite number, with a default when the key is absent. Numeric strings such as "0x77" are accepted. */
function readNumber(raw: RawConfig, key: string, fallback?: number): number {
	const value = raw[key];
	if (value === undefined && fallback !== undefined) return fallback;
	const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	if (typeof parsed !== "number" || !Number.isFinite(parsed)) {
		throw new Error(`config.json: "${key}" must be a number`);
	}
	return parsed;
}

/** Reads a boolean, with a default when the key is absent. */
function readBoolean(raw: RawConfig, key: string, fallback: boolean): boolean {
	const value = raw[key];
	if (value === undefined) return fallback;
	if (typeof value !== "boolean") throw new Error(`config.json: "${key}" must be true or false`);
	return value;
}

/** Reads an optional nested object. */
function readSection(raw: RawConfig, key: string): RawConfig {
	const value = raw[key];
	if (value === undefined) return {};
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`config.json: "${key}" must be an object`);
	}
	return value as RawConfig;
}

/** A threshold of 0 would leave a key of the AT42QT2120 touched for ever. */
function readKeyThreshold(touchPad: RawConfig): number {
	const threshold = readNumber(touchPad, "keyThreshold", 10);
	if (!Number.isInteger(threshold) || threshold < 1 || threshold > 255) {
		throw new Error(`config.json: "keyThreshold" must be an integer between 1 and 255`);
	}
	return threshold;
}

/** `dashboardPath` is one path, or a list of paths (one per touch pad). */
function readDashboardPaths(raw: RawConfig): string[] {
	const value = raw.dashboardPath;
	const paths = typeof value === "string" ? [value] : value;
	if (!Array.isArray(paths) || paths.length === 0 || !paths.every((path) => typeof path === "string")) {
		throw new Error(`config.json: "dashboardPath" must be a path or a non-empty list of paths`);
	}
	return paths as string[];
}

/** `dashboardName` is optional: a missing name is derived from the path of the dashboard. */
function readDashboardNames(raw: RawConfig, paths: string[]): string[] {
	const value = raw.dashboardName ?? [];
	const names = typeof value === "string" ? [value] : value;
	if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) {
		throw new Error(`config.json: "dashboardName" must be a name or a list of names`);
	}
	return paths.map((path, index) => (names[index] as string) || (path.split("/").filter(Boolean).at(-1) ?? path));
}

/** Resolves a path of the configuration against the project root. */
function resolvePath(path: string): string {
	return path.startsWith("/") ? path : `${PROJECT_ROOT}${path}`;
}

/**
 * Validates the content of `config.json`.
 * @param raw Parsed JSON.
 * @returns The configuration, defaults applied.
 * @throws When a key is missing or has the wrong type.
 */
export function parseConfig(raw: unknown): AppConfig {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error("config.json must contain a JSON object");
	}
	const root = raw as RawConfig;
	const touchPad = readSection(root, "touchPad");
	const bme680 = readSection(root, "bme680");
	const dashboardPaths = readDashboardPaths(root);

	return {
		mock: readBoolean(root, "mock", false),
		vcomEink: readNumber(root, "vcomEink"),
		delayInSec: readNumber(root, "delayInSec", 60),
		fullRefreshIntervalSec: readNumber(root, "fullRefreshIntervalSec", 60),
		homeAssistantUrl: readString(root, "homeAssistantUrl"),
		homeAssistantToken: readString(root, "homeAssistantToken"),
		dashboardPaths,
		dashboardNames: readDashboardNames(root, dashboardPaths),
		lang: readString(root, "lang", ""),
		theme: readString(root, "theme", ""),
		zoom: readNumber(root, "zoom", 1),
		serverPort: readNumber(root, "serverPort", 8080),
		touchPad: {
			enabled: readBoolean(touchPad, "enabled", true),
			address: readNumber(touchPad, "address", 0x5a),
			touchThreshold: readNumber(touchPad, "touchThreshold", 12),
			releaseThreshold: readNumber(touchPad, "releaseThreshold", 6),
			keyThreshold: readKeyThreshold(touchPad),
		},
		bme680: {
			enabled: readBoolean(bme680, "enabled", true),
			address: readNumber(bme680, "address", 0x77),
			temperatureOffset: readNumber(bme680, "temperatureOffset", 1.3255),
			configFile: resolvePath(readString(bme680, "configFile", "build/Release/bsec_iaq.config")),
			stateFile: resolvePath(readString(bme680, "stateFile", "data/bsec_iaq.state")),
			bme688ConfigFile: resolvePath(readString(bme680, "bme688ConfigFile", "build/Release/bme688/bsec_iaq.config")),
			bme688StateFile: resolvePath(readString(bme680, "bme688StateFile", "data/bsec_iaq_688.state")),
		},
	};
}

/**
 * Loads `config.json`.
 * @param path Location of the file, the root of the project by default.
 * @throws When the file is missing, is not JSON, or does not validate.
 */
export function loadConfig(path = `${PROJECT_ROOT}config.json`): AppConfig {
	let text: string;
	try {
		text = Deno.readTextFileSync(path);
	} catch (error) {
		throw new Error(`cannot read ${path} (copy config.json.sample and edit it): ${(error as Error).message}`);
	}

	try {
		return parseConfig(JSON.parse(text));
	} catch (error) {
		throw new Error(`${path}: ${(error as Error).message}`);
	}
}
