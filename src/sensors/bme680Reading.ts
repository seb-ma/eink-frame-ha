/**
 * What the BME680 sensor measures and what BSEC derives from it.
 * @packageDocumentation
 */

/** One sensor cycle (~3 s), as produced by the native addon. */
export interface Bme680Reading {
	/** BSEC time stamp: nanoseconds on the monotonic clock (since boot). */
	timestampNs: number;
	/** Indoor air quality index, 0 (clean) to 500 (heavily polluted). */
	iaq: number;
	/** Reliability of the IAQ: 0 = just started ... 3 = calibrated. */
	iaqAccuracy: number;
	/** Temperature compensated for the sensor's self-heating, in °C. */
	temperature: number;
	/** Relative humidity compensated for the sensor's self-heating, in %. */
	humidity: number;
	staticIaq: number;
	/** CO2 equivalent, in ppm. */
	co2Equivalent: number;
	/** Breath VOC equivalent, in ppm. */
	breathVocEquivalent: number;
	gasPercentage: number;
	compensatedGas: number;
	/** Pressure, in Pa. */
	rawPressure: number;
	/** Temperature before compensation, in °C. */
	rawTemperature: number;
	/** Relative humidity before compensation, in %. */
	rawHumidity: number;
	/** Gas resistance, in ohm. */
	rawGas: number;
	rawGasIndex: number;
	stabStatus: number;
	runInStatus: number;
	/** Return code of BSEC: 0 = ok, positive = warning. */
	bsecStatus: number;
}

/** A reading and the moment this process received it. */
export interface TimedReading {
	reading: Bme680Reading;
	/** `Date.now()` when the reading was received. */
	receivedAt: number;
}

/** Rounds to two decimals, the precision the former standalone program wrote. */
const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * Body of `GET /api/bme680`.
 *
 * Same keys and precision as the JSON file the former `bme680_bsec` program
 * wrote, so the Home Assistant sensors reading it keep working unchanged.
 * @param reading Reading to publish.
 */
export function toApiPayload(reading: Bme680Reading): Record<string, number> {
	// biome-ignore-start lint/style/useNamingConvention: keys are the public JSON API consumed by Home Assistant
	return {
		timestamp: reading.timestampNs,
		iaq: round2(reading.iaq),
		iaq_accuracy: reading.iaqAccuracy,
		temperature: round2(reading.temperature),
		humidity: round2(reading.humidity),
		static_iaq: round2(reading.staticIaq),
		co2_equivalent: round2(reading.co2Equivalent),
		breath_voc_equivalent: round2(reading.breathVocEquivalent),
		gas_percentage: round2(reading.gasPercentage),
		compensated_gas: round2(reading.compensatedGas),
		raw_pressure: round2(reading.rawPressure),
		raw_temp: round2(reading.rawTemperature),
		raw_humidity: round2(reading.rawHumidity),
		raw_gas: round2(reading.rawGas),
		raw_gas_index: reading.rawGasIndex,
		stab_status: round2(reading.stabStatus),
		run_in_status: round2(reading.runInStatus),
		bsec_status: reading.bsecStatus,
	};
	// biome-ignore-end lint/style/useNamingConvention: keys are the public JSON API consumed by Home Assistant
}
