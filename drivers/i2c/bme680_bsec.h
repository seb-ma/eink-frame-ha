/*
 * bme680_bsec - BME680 or BME688 environmental sensor driven by Bosch's BSEC 2.x
 * library. The two sensors are told apart at run time: each has its own BSEC
 * configuration and state file.
 *
 * Replaces Bosch's example integration layer (examples/bsec_iot_example/
 * bsec_integration.c) with a single-sensor implementation, so that no Bosch file
 * has to be edited: bsec_integration.h hard-codes NUM_OF_SENS 8 and OUTPUT_MODE
 * CLASSIFICATION, which cannot be overridden from the command line.
 *
 * Unlike the former standalone program, this module has no main loop and never
 * waits: bme680_step() is a small state machine meant to be called every
 * ~100 ms by the thread that owns the I2C bus (see i2c_bus.h), next to the other
 * I2C devices. That is what lets the sensor and the touch pads share the bus
 * without conflicts, in the same process.
 *
 * One sensor only: the state is kept in module variables.
 */
#ifndef BME680_BSEC_H
#define BME680_BSEC_H

#include <stddef.h>
#include <stdint.h>

/* Everything BSEC computes during one sensor cycle (~3 s in LP mode). */
typedef struct
{
    int64_t timestamp_ns;        /* BSEC time stamp, ns on the monotonic clock */
    float   iaq;                 /* indoor air quality index, 0..500 */
    uint8_t iaq_accuracy;        /* 0 = unreliable ... 3 = calibrated */
    float   temperature;         /* heat-compensated, degrees Celsius */
    float   humidity;            /* heat-compensated, % relative humidity */
    float   static_iaq;
    float   co2_equivalent;      /* ppm */
    float   breath_voc_equivalent; /* ppm */
    float   gas_percentage;
    float   compensated_gas;
    float   raw_pressure;        /* Pa */
    float   raw_temperature;     /* degrees Celsius, before heat compensation */
    float   raw_humidity;        /* % relative humidity, before heat compensation */
    float   raw_gas;             /* ohm */
    uint8_t raw_gas_index;
    float   stab_status;
    float   run_in_status;
    int     bsec_status;         /* return code of bsec_do_steps_m(): 0 ok, > 0 warning */
} bme680_sample_t;

typedef struct
{
    uint8_t     i2c_address;  /* 0x76 or 0x77 */
    float       temp_offset;  /* self-heating compensation, degrees Celsius */
    const char *config_file;  /* serialized BSEC configuration, NULL = BSEC defaults */
    const char *state_file;   /* where the learned BSEC state is persisted, NULL = no persistence */
    const char *config_file_688; /* same as config_file, used when the sensor is a BME688 */
    const char *state_file_688;  /* same as state_file, used when the sensor is a BME688 */
} bme680_options_t;

/*
 * Initialize the sensor and BSEC: load the configuration and the saved state,
 * subscribe to the outputs. The I2C bus must already be open.
 *
 * err / err_len : buffer receiving a human readable reason on failure
 *
 * return  0 on success, -1 on failure (nothing is left allocated)
 */
int bme680_open(const bme680_options_t *options, char *err, size_t err_len);

/*
 * Advance the measurement state machine. Never blocks for more than a few
 * milliseconds. Call it every ~100 ms.
 *
 * out  receives the new values when 1 is returned
 *
 * return  1 when a new sample is available in *out, 0 when there is nothing new,
 *         -1 on a fatal error (reason in err): the caller should bme680_close()
 *         and, if it wants to retry, bme680_open() again
 */
int bme680_step(bme680_sample_t *out, char *err, size_t err_len);

/* Save the BSEC state, release BSEC. Safe to call on a closed sensor. */
void bme680_close(void);

/* Tell whether bme680_open() succeeded and the sensor is still open. */
int bme680_is_open(void);

#endif /* BME680_BSEC_H */
