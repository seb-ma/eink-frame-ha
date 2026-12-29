/*
 * bme680_bsec - see bme680_bsec.h.
 *
 * The I2C transport goes through i2c_bus (bcm2835, BSC1): it gives real
 * repeated-start transactions on multi-byte register reads.
 */

#define _XOPEN_SOURCE 700

#include "bme680_bsec.h"

#include <errno.h>
#include <inttypes.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "bme68x.h"
#include "bsec_datatypes.h"
#include "bsec_interface_multi.h"
#include "i2c_bus.h"

/* --------------------------------------------------------------------- */
/* Configuration                                                          */
/* --------------------------------------------------------------------- */

/* 3 s period: must match the deployed config (bme680_iaq_*_3s_*d). */
#define BSEC_RATE BSEC_SAMPLE_RATE_LP

/* BSEC instance size used only if bsec_get_instance_size_m() reports 0. */
#define BSEC_INSTANCE_FALLBACK 3272u

/* Samples between two state saves (one sample is ~3 s in LP mode: about 1 h). */
#define STATE_SAVE_INTERVAL 1200u

/* Margin added to the heater duration before reading a forced conversion:
 * covers the TPH conversion time (at most ~196 ms at 16x oversampling). */
#define FORCED_EXTRA_WAIT_MS 250u

/* The forced conversion may need a little longer than announced: the data is
 * polled every RETRY_DELAY_MS, at most READ_ATTEMPTS times. */
#define READ_ATTEMPTS  10u
#define RETRY_DELAY_MS 20u

#define PATH_MAX_LEN 256u

/*
 * process_data bits.
 *
 * BSEC_CHECK_INPUT() lives in bsec_integration.h, which this file deliberately
 * does not compile; bsec_datatypes.h provides BSEC_PROCESS_* with the very same
 * semantics (1 << (BSEC_INPUT_x - 1)). Only HEATSOURCE has no constant there, so
 * it is derived from the enum, keeping the code correct for any library version
 * that renumbers the identifiers.
 */
#define BSEC_PROCESS_HEATSOURCE (UINT32_C(1) << (BSEC_INPUT_HEATSOURCE - 1))

#define N_ELEMS(a) (sizeof(a) / sizeof((a)[0]))

/* --------------------------------------------------------------------- */
/* Module state                                                           */
/* --------------------------------------------------------------------- */

/* What the state machine is waiting for. */
typedef enum
{
    PHASE_IDLE,      /* waiting for BSEC's next_call, then start a forced measurement */
    PHASE_MEASURING  /* measurement started, waiting for the conversion to finish */
} phase_t;

static struct
{
    int                  opened;
    struct bme68x_dev    dev;
    uint8_t              i2c_addr;      /* target of the bus callbacks (dev.intf_ptr) */
    void                *bsec;          /* BSEC instance, allocated at open */
    float                temp_offset;
    char                 state_file[PATH_MAX_LEN];

    /* Sensor settings last applied. */
    struct bme68x_conf       conf;
    struct bme68x_heatr_conf heatr;
    uint8_t                  op_mode;
    bsec_bme_settings_t      settings;

    /* Measurement in progress (PHASE_MEASURING). */
    phase_t              phase;
    int64_t              measure_ts_ns; /* time stamp handed to BSEC for this measurement */
    int64_t              ready_at_ns;   /* when to read the conversion */
    uint32_t             process_data;  /* inputs BSEC wants for this measurement */
    uint32_t             read_attempts;

    uint32_t             samples_since_save;
} g;

/* --------------------------------------------------------------------- */
/* Small helpers                                                          */
/* --------------------------------------------------------------------- */

/* Fill the caller's error buffer. */
static void set_error(char *err, size_t err_len, const char *fmt, ...) __attribute__((format(printf, 3, 4)));

static void set_error(char *err, size_t err_len, const char *fmt, ...)
{
    va_list args;

    if (err == NULL || err_len == 0)
        return;

    va_start(args, fmt);
    vsnprintf(err, err_len, fmt, args);
    va_end(args);
}

/*
 * Monotonic timestamp in nanoseconds.
 *
 * CLOCK_MONOTONIC keeps the BSEC time base immune to NTP steps and timezone
 * changes.
 */
static int64_t now_ns(void)
{
    struct timespec spec;

    clock_gettime(CLOCK_MONOTONIC, &spec);

    return ((int64_t)spec.tv_sec * 1000000000LL) + (int64_t)spec.tv_nsec;
}

/* --------------------------------------------------------------------- */
/* bme68x driver callbacks                                                */
/* --------------------------------------------------------------------- */

/*
 * Write: register address then payload, single START/STOP.
 *
 * intf_ptr points to the device I2C address (uint8_t).
 */
static int8_t bus_write(uint8_t reg_addr, const uint8_t *reg_data_ptr, uint32_t data_len, void *intf_ptr)
{
    uint8_t buf[64];

    if (reg_data_ptr == NULL || data_len + 1u > sizeof(buf))
        return BME68X_E_COM_FAIL;

    /* buf holds the register address followed by the payload. */
    buf[0] = reg_addr;
    memcpy(&buf[1], reg_data_ptr, data_len);

    return i2c_bus_write(*(const uint8_t *)intf_ptr, buf, data_len + 1u) == 0 ? BME68X_OK : BME68X_E_COM_FAIL;
}

/* Read: register address, repeated START, then read. */
static int8_t bus_read(uint8_t reg_addr, uint8_t *reg_data_ptr, uint32_t data_len, void *intf_ptr)
{
    if (reg_data_ptr == NULL)
        return BME68X_E_COM_FAIL;

    return i2c_bus_read_reg(*(const uint8_t *)intf_ptr, reg_addr, reg_data_ptr, data_len) == 0
               ? BME68X_OK
               : BME68X_E_COM_FAIL;
}

/* Sleep for the requested duration. Only used by the driver for waits of a few ms. */
static void delay_us_cb(uint32_t t_us, void *intf_ptr)
{
    struct timespec ts;

    (void)intf_ptr;

    ts.tv_sec  = (time_t)(t_us / 1000000u);
    ts.tv_nsec = (long)(t_us % 1000000u) * 1000L;

    /* Resume with the remaining time after a signal. */
    while (nanosleep(&ts, &ts) == -1 && errno == EINTR)
        ;
}

/* --------------------------------------------------------------------- */
/* Persistence                                                            */
/* --------------------------------------------------------------------- */

/* Return the 32-bit little-endian value stored at p. */
static uint32_t le32(const uint8_t *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

/*
 * Copy a binary file into a caller-provided buffer.
 *
 * return  number of bytes copied, or 0 on failure
 */
static uint32_t binary_load(const char *filename, uint32_t offset, uint8_t *b_buffer, uint32_t n_buffer)
{
    struct stat fileinfo;
    uint64_t payload;
    size_t copied;
    FILE *file_ptr;

    if (stat(filename, &fileinfo) != 0)
        return 0;

    /* st_size is signed: subtracting offset in unsigned arithmetic would wrap to
     * ~4 GB and hide a bad offset behind a "bigger than buffer" message. */
    if ((uint64_t)fileinfo.st_size < (uint64_t)offset)
    {
        fprintf(stderr, "bme680: %s is smaller than offset %u\n", filename, (unsigned)offset);
        return 0;
    }

    payload = (uint64_t)fileinfo.st_size - (uint64_t)offset;

    if (payload > (uint64_t)n_buffer)
    {
        fprintf(stderr, "bme680: %s holds %" PRIu64 " bytes, buffer is %u\n", filename, payload, (unsigned)n_buffer);
        return 0;
    }

    file_ptr = fopen(filename, "rb");
    if (!file_ptr)
    {
        fprintf(stderr, "bme680: cannot open %s: %s\n", filename, strerror(errno));
        return 0;
    }

    if (fseek(file_ptr, (long)offset, SEEK_SET) != 0)
    {
        fprintf(stderr, "bme680: cannot seek in %s: %s\n", filename, strerror(errno));
        fclose(file_ptr);
        return 0;
    }

    copied = fread(b_buffer, 1, (size_t)payload, file_ptr);
    fclose(file_ptr);

    if (copied != (size_t)payload)
        fprintf(stderr, "bme680: short read on %s (%zu/%" PRIu64 ")\n", filename, copied, payload);

    return (uint32_t)copied;
}

/*
 * Tell whether a candidate blob is a self-describing BSEC configuration.
 *
 * Every serialized configuration stores the version tag in bytes 0..3 (read
 * reversed: {0,1,6,2} is 2.6.1.0) and its own payload length in bytes 12..15,
 * always equal to the total length minus the 24-byte header: 454 -> 430 for BSEC
 * 1.4.7.4, 1943 -> 1919 for the full 2.6.1.0 blob and 492 -> 468 for the reduced
 * bsec_IAQ variant. That relation is the only reliable way to tell the 4-byte
 * *.config file prefix apart from the blob itself.
 */
static int blob_is_self_consistent(const uint8_t *blob, uint32_t len)
{
    if (len < 28)
        return 0;

    return le32(&blob[12]) + 24u == len;
}

/*
 * Load the serialized BSEC configuration.
 *
 * Bosch *.config files carry 4 bytes in front of the blob (the payload length,
 * e.g. {236,1,0,0} = 492) while the *.c arrays embedded in their examples do not.
 * Feeding the file at the wrong offset makes the library read the version tag
 * from the wrong place and answer BSEC_E_CONFIG_VERSIONMISMATCH (-34), which says
 * nothing about the real cause. Both alignments are tried and the
 * self-consistent one is kept.
 *
 * return  number of bytes copied, or 0 when no usable configuration is found
 */
static uint32_t config_load(const char *filename, uint8_t *config_buffer, uint32_t n_buffer)
{
    static const uint32_t offsets[] = {4u, 0u};
    struct stat st;
    uint32_t len = 0;
    size_t i;

    if (stat(filename, &st) != 0)
    {
        fprintf(stderr, "bme680: cannot read configuration %s: %s\n", filename, strerror(errno));
        return 0;
    }

    for (i = 0; i < N_ELEMS(offsets); i++)
    {
        len = binary_load(filename, offsets[i], config_buffer, n_buffer);

        if (blob_is_self_consistent(config_buffer, len))
        {
            fprintf(stderr, "bme680: configuration %s, %lld B, offset %u, blob %u B, version %u.%u.%u.%u\n", filename,
                    (long long)st.st_size, (unsigned)offsets[i], (unsigned)len, config_buffer[3], config_buffer[2],
                    config_buffer[1], config_buffer[0]);
            return len;
        }

        if (len >= 28)
            fprintf(stderr, "bme680: offset %u rejected, internal length %u + 24 != %u\n", (unsigned)offsets[i],
                    (unsigned)le32(&config_buffer[12]), (unsigned)len);
    }

    fprintf(stderr, "bme680: no alignment of %s yields a self-consistent blob, running on BSEC defaults\n", filename);
    return 0;
}

/*
 * Persist the BSEC state.
 *
 * Written aside then renamed: a power cut or a kill in the middle leaves the
 * previous state, not an empty file and days of calibration lost.
 */
static void state_save(const uint8_t *state_buffer, uint32_t length)
{
    char tmp_file[PATH_MAX_LEN + 4];
    FILE *f;
    int ok;

    if (g.state_file[0] == '\0')
        return;

    snprintf(tmp_file, sizeof(tmp_file), "%s.tmp", g.state_file);
    f = fopen(tmp_file, "wb");

    /* Without this check, a read-only directory makes fwrite() dereference a
     * NULL FILE*. */
    if (!f)
    {
        fprintf(stderr, "bme680: cannot write %s: %s\n", tmp_file, strerror(errno));
        return;
    }

    ok = fwrite(state_buffer, 1, length, f) == length && fflush(f) == 0 && fsync(fileno(f)) == 0;
    if (fclose(f) != 0)
        ok = 0;

    if (!ok || rename(tmp_file, g.state_file) != 0)
    {
        fprintf(stderr, "bme680: cannot save %s: %s\n", g.state_file, strerror(errno));
        remove(tmp_file);
    }
}

/* Retrieve the library state and persist it. */
static bsec_library_return_t save_state(void)
{
    uint8_t state[BSEC_MAX_STATE_BLOB_SIZE];
    uint8_t work[BSEC_MAX_WORKBUFFER_SIZE];
    uint32_t n_state = 0;
    bsec_library_return_t status;

    status = bsec_get_state_m(g.bsec, 0, state, sizeof(state), work, sizeof(work), &n_state);
    if (status == BSEC_OK)
        state_save(state, n_state);

    return status;
}

/* --------------------------------------------------------------------- */
/* BSEC subscription                                                      */
/* --------------------------------------------------------------------- */

/* All outputs this build knows about. GAS_PERCENTAGE and COMPENSATED_GAS are the
 * newest ones and are absent from some library variants. */
static const uint8_t k_outputs_full[] = {
    BSEC_OUTPUT_RAW_PRESSURE,
    BSEC_OUTPUT_RAW_TEMPERATURE,
    BSEC_OUTPUT_RAW_HUMIDITY,
    BSEC_OUTPUT_RAW_GAS,
    BSEC_OUTPUT_IAQ,
    BSEC_OUTPUT_SENSOR_HEAT_COMPENSATED_TEMPERATURE,
    BSEC_OUTPUT_SENSOR_HEAT_COMPENSATED_HUMIDITY,
    BSEC_OUTPUT_STATIC_IAQ,
    BSEC_OUTPUT_CO2_EQUIVALENT,
    BSEC_OUTPUT_BREATH_VOC_EQUIVALENT,
    BSEC_OUTPUT_STABILIZATION_STATUS,
    BSEC_OUTPUT_RUN_IN_STATUS,
    BSEC_OUTPUT_GAS_PERCENTAGE,
    BSEC_OUTPUT_COMPENSATED_GAS};

/* Everything except the two newest outputs. */
static const uint8_t k_outputs_core[] = {
    BSEC_OUTPUT_RAW_PRESSURE,
    BSEC_OUTPUT_RAW_TEMPERATURE,
    BSEC_OUTPUT_RAW_HUMIDITY,
    BSEC_OUTPUT_RAW_GAS,
    BSEC_OUTPUT_IAQ,
    BSEC_OUTPUT_SENSOR_HEAT_COMPENSATED_TEMPERATURE,
    BSEC_OUTPUT_SENSOR_HEAT_COMPENSATED_HUMIDITY,
    BSEC_OUTPUT_STATIC_IAQ,
    BSEC_OUTPUT_CO2_EQUIVALENT,
    BSEC_OUTPUT_BREATH_VOC_EQUIVALENT,
    BSEC_OUTPUT_STABILIZATION_STATUS,
    BSEC_OUTPUT_RUN_IN_STATUS};

/* Strict minimum: measured values plus IAQ. */
static const uint8_t k_outputs_min[] = {
    BSEC_OUTPUT_RAW_PRESSURE,
    BSEC_OUTPUT_RAW_TEMPERATURE,
    BSEC_OUTPUT_RAW_HUMIDITY,
    BSEC_OUTPUT_RAW_GAS,
    BSEC_OUTPUT_IAQ};

/* Request one set of virtual sensors. Returns the library code, BSEC_OK on success. */
static bsec_library_return_t subscribe_outputs(const uint8_t *ids, size_t n, float sample_rate)
{
    bsec_sensor_configuration_t requested[N_ELEMS(k_outputs_full)];
    bsec_sensor_configuration_t required[BSEC_MAX_PHYSICAL_SENSOR];
    uint8_t n_required = BSEC_MAX_PHYSICAL_SENSOR;
    size_t i;

    for (i = 0; i < n; i++)
    {
        requested[i].sensor_id   = ids[i];
        requested[i].sample_rate = sample_rate;
    }

    return bsec_update_subscription_m(g.bsec, requested, (uint8_t)n, required, &n_required);
}

/*
 * Subscribe to the richest output set the linked library accepts.
 *
 * A positive return code is a warning (BSEC_W_SU_*), typically an output that
 * does not exist in this library variant: the set is reduced and retried instead
 * of aborting as Bosch's example does.
 *
 * return  BSEC_OK when a set was accepted, a negative code on failure
 */
static bsec_library_return_t bsec_subscribe(float sample_rate)
{
    bsec_library_return_t status;

    status = subscribe_outputs(k_outputs_full, N_ELEMS(k_outputs_full), sample_rate);
    if (status == BSEC_OK)
    {
        fprintf(stderr, "bme680: subscribed to %zu outputs\n", N_ELEMS(k_outputs_full));
        return BSEC_OK;
    }
    fprintf(stderr, "bme680: full output set -> %d, retrying without gas_percentage/compensated_gas\n", (int)status);

    status = subscribe_outputs(k_outputs_core, N_ELEMS(k_outputs_core), sample_rate);
    if (status == BSEC_OK)
    {
        fprintf(stderr, "bme680: subscribed to %zu outputs\n", N_ELEMS(k_outputs_core));
        return BSEC_OK;
    }
    fprintf(stderr, "bme680: core output set -> %d, retrying with raw + IAQ only\n", (int)status);

    status = subscribe_outputs(k_outputs_min, N_ELEMS(k_outputs_min), sample_rate);
    if (status == BSEC_OK)
    {
        fprintf(stderr, "bme680: subscribed to %zu outputs (degraded)\n", N_ELEMS(k_outputs_min));
        return BSEC_OK;
    }

    /* Positive codes do not stop processing: keep the last one as a warning. */
    if (status > 0)
        fprintf(stderr, "bme680: subscription warning %d, continuing\n", (int)status);

    return status;
}

/* --------------------------------------------------------------------- */
/* Sensor helpers                                                         */
/* --------------------------------------------------------------------- */

/* Temperature in degrees Celsius, whatever the driver's numeric mode. */
static float sensor_temperature(const struct bme68x_data *d)
{
#ifdef BME68X_USE_FPU
    return d->temperature;
#else
    return (float)d->temperature / 100.0f;
#endif
}

/* Relative humidity in percent. */
static float sensor_humidity(const struct bme68x_data *d)
{
#ifdef BME68X_USE_FPU
    return d->humidity;
#else
    return (float)d->humidity / 1000.0f;
#endif
}

/*
 * Apply the settings requested by BSEC to the sensor and start a forced
 * measurement.
 *
 * BSEC uses forced mode in LP sampling; parallel mode is not needed by a *_3s_*
 * configuration and is therefore not implemented.
 *
 * return  0 on success, -1 on failure (reason in err)
 */
static int apply_sensor_settings(const bsec_bme_settings_t *s, char *err, size_t err_len)
{
    if (s->op_mode == BME68X_SLEEP_MODE)
    {
        if (g.op_mode != BME68X_SLEEP_MODE && bme68x_set_op_mode(BME68X_SLEEP_MODE, &g.dev) == BME68X_OK)
            g.op_mode = BME68X_SLEEP_MODE;

        return 0;
    }

    if (bme68x_get_conf(&g.conf, &g.dev) != BME68X_OK)
    {
        set_error(err, err_len, "bme68x_get_conf failed");
        return -1;
    }

    g.conf.os_hum  = s->humidity_oversampling;
    g.conf.os_temp = s->temperature_oversampling;
    g.conf.os_pres = s->pressure_oversampling;

    if (bme68x_set_conf(&g.conf, &g.dev) != BME68X_OK)
    {
        set_error(err, err_len, "bme68x_set_conf failed");
        return -1;
    }

    /* run_gas is 0 while BSEC does not need a gas measurement yet. */
    g.heatr.enable     = s->run_gas ? BME68X_ENABLE : BME68X_DISABLE;
    g.heatr.heatr_temp = s->heater_temperature;
    g.heatr.heatr_dur  = s->heater_duration;

    if (bme68x_set_heatr_conf(BME68X_FORCED_MODE, &g.heatr, &g.dev) != BME68X_OK)
    {
        set_error(err, err_len, "bme68x_set_heatr_conf failed");
        return -1;
    }

    if (bme68x_set_op_mode(BME68X_FORCED_MODE, &g.dev) != BME68X_OK)
    {
        set_error(err, err_len, "bme68x_set_op_mode(FORCED) failed");
        return -1;
    }

    g.op_mode = BME68X_FORCED_MODE;
    return 0;
}

/* --------------------------------------------------------------------- */
/* BSEC processing                                                        */
/* --------------------------------------------------------------------- */

/* Map the BSEC outputs onto the sample handed to the caller. */
static void extract_outputs(const bsec_output_t *bsec_outputs, uint8_t n, bme680_sample_t *out)
{
    uint8_t i;

    memset(out, 0, sizeof(*out));

    for (i = 0; i < n; i++)
    {
        const float signal = bsec_outputs[i].signal;

        switch (bsec_outputs[i].sensor_id)
        {
            case BSEC_OUTPUT_IAQ:
                out->iaq          = signal;
                out->iaq_accuracy = bsec_outputs[i].accuracy;
                break;
            case BSEC_OUTPUT_STATIC_IAQ:
                out->static_iaq = signal;
                break;
            case BSEC_OUTPUT_CO2_EQUIVALENT:
                out->co2_equivalent = signal;
                break;
            case BSEC_OUTPUT_BREATH_VOC_EQUIVALENT:
                out->breath_voc_equivalent = signal;
                break;
            case BSEC_OUTPUT_SENSOR_HEAT_COMPENSATED_TEMPERATURE:
                out->temperature = signal;
                break;
            case BSEC_OUTPUT_SENSOR_HEAT_COMPENSATED_HUMIDITY:
                out->humidity = signal;
                break;
            case BSEC_OUTPUT_RAW_PRESSURE:
                out->raw_pressure = signal;
                break;
            case BSEC_OUTPUT_RAW_TEMPERATURE:
                out->raw_temperature = signal;
                break;
            case BSEC_OUTPUT_RAW_HUMIDITY:
                out->raw_humidity = signal;
                break;
            case BSEC_OUTPUT_RAW_GAS:
                out->raw_gas = signal;
                break;
            case BSEC_OUTPUT_RAW_GAS_INDEX:
                out->raw_gas_index = (uint8_t)signal;
                break;
            case BSEC_OUTPUT_STABILIZATION_STATUS:
                out->stab_status = signal;
                break;
            case BSEC_OUTPUT_RUN_IN_STATUS:
                out->run_in_status = signal;
                break;
            case BSEC_OUTPUT_GAS_PERCENTAGE:
                out->gas_percentage = signal;
                break;
            case BSEC_OUTPUT_COMPENSATED_GAS:
                out->compensated_gas = signal;
                break;
            default:
                continue;
        }

        /* All outputs of one step share the same time stamp. */
        out->timestamp_ns = bsec_outputs[i].time_stamp;
    }
}

/*
 * Feed one measurement to BSEC.
 *
 * Only the two gas inputs are conditioned on the gas-valid flag: temperature,
 * humidity and pressure must be passed on every cycle or BSEC never receives the
 * data it needs to start.
 *
 * out_ready  set to 1 when BSEC produced outputs, copied into *out
 *
 * return  BSEC_OK on success, the library code otherwise
 */
static bsec_library_return_t process_measurement(int64_t ts_ns, const struct bme68x_data *d, uint32_t process_data,
                                                 bme680_sample_t *out, int *out_ready)
{
    bsec_input_t inputs[BSEC_MAX_PHYSICAL_SENSOR];
    bsec_output_t outputs[BSEC_NUMBER_OUTPUTS];
    uint8_t n_in = 0;
    uint8_t n_out = BSEC_NUMBER_OUTPUTS;
    bsec_library_return_t status;
    int gas_valid = (d->status & BME68X_GASM_VALID_MSK) != 0;

    if (process_data & BSEC_PROCESS_HEATSOURCE)
    {
        inputs[n_in].sensor_id  = BSEC_INPUT_HEATSOURCE;
        inputs[n_in].signal     = g.temp_offset;
        inputs[n_in].time_stamp = ts_ns;
        n_in++;
    }

    if (process_data & BSEC_PROCESS_TEMPERATURE)
    {
        inputs[n_in].sensor_id  = BSEC_INPUT_TEMPERATURE;
        inputs[n_in].signal     = sensor_temperature(d);
        inputs[n_in].time_stamp = ts_ns;
        n_in++;
    }

    if (process_data & BSEC_PROCESS_HUMIDITY)
    {
        inputs[n_in].sensor_id  = BSEC_INPUT_HUMIDITY;
        inputs[n_in].signal     = sensor_humidity(d);
        inputs[n_in].time_stamp = ts_ns;
        n_in++;
    }

    if (process_data & BSEC_PROCESS_PRESSURE)
    {
        inputs[n_in].sensor_id  = BSEC_INPUT_PRESSURE;
        inputs[n_in].signal     = (float)d->pressure;
        inputs[n_in].time_stamp = ts_ns;
        n_in++;
    }

    if (gas_valid && (process_data & BSEC_PROCESS_GAS))
    {
        inputs[n_in].sensor_id  = BSEC_INPUT_GASRESISTOR;
        inputs[n_in].signal     = (float)d->gas_resistance;
        inputs[n_in].time_stamp = ts_ns;
        n_in++;
    }

    if (gas_valid && (process_data & BSEC_PROCESS_PROFILE_PART))
    {
        inputs[n_in].sensor_id  = BSEC_INPUT_PROFILE_PART;
        inputs[n_in].signal     = (g.op_mode == BME68X_FORCED_MODE) ? 0.0f : (float)d->gas_index;
        inputs[n_in].time_stamp = ts_ns;
        n_in++;
    }

    if (n_in == 0)
        return BSEC_OK;

    status = bsec_do_steps_m(g.bsec, inputs, n_in, outputs, &n_out);
    if (status < 0)
    {
        fprintf(stderr, "bme680: bsec_do_steps_m failed: %d\n", (int)status);
        return status;
    }
    if (status > 0)
        fprintf(stderr, "bme680: bsec_do_steps_m warning: %d\n", (int)status);

    if (n_out != 0)
    {
        extract_outputs(outputs, n_out, out);
        out->bsec_status = (int)status;
        *out_ready       = 1;
    }

    return status;
}

/* --------------------------------------------------------------------- */
/* State machine                                                          */
/* --------------------------------------------------------------------- */

/*
 * PHASE_IDLE: when BSEC's next_call has come, ask it for the sensor settings,
 * apply them and start a forced measurement.
 *
 * return  0 on success, -1 on a fatal error
 */
static int step_idle(int64_t now, char *err, size_t err_len)
{
    bsec_library_return_t status;

    if (now < g.settings.next_call)
        return 0;

    status = bsec_sensor_control_m(g.bsec, now, &g.settings);
    if (status < 0)
    {
        set_error(err, err_len, "bsec_sensor_control_m failed: %d", (int)status);
        return -1;
    }
    if (status > 0)
        fprintf(stderr, "bme680: bsec_sensor_control_m warning: %d\n", (int)status);

    if (apply_sensor_settings(&g.settings, err, err_len) != 0)
        return -1;

    if (g.settings.trigger_measurement && g.settings.op_mode != BME68X_SLEEP_MODE)
    {
        g.phase         = PHASE_MEASURING;
        g.measure_ts_ns = now;
        g.process_data  = g.settings.process_data;
        g.read_attempts = 0;

        /* The conversion lasts the gas heater duration plus the TPH conversion
         * time, which is why BSEC's heater_duration alone is not enough. */
        g.ready_at_ns = now + (int64_t)(g.settings.heater_duration + FORCED_EXTRA_WAIT_MS) * 1000000LL;
    }

    return 0;
}

/*
 * PHASE_MEASURING: once the conversion is over, read it, feed BSEC.
 *
 * bme68x_get_data() reports 0 fields while no new data is available, so the read
 * is retried a few times instead of trusting a fixed delay.
 *
 * return  1 when *out was filled, 0 when there is nothing new yet, -1 on a fatal error
 */
static int step_measuring(int64_t now, bme680_sample_t *out, char *err, size_t err_len)
{
    struct bme68x_data data[3];
    uint8_t n_fields = 0;
    uint8_t i;
    int8_t rslt;
    int ready = 0;

    if (now < g.ready_at_ns)
        return 0;

    /* "No new data" is a warning, not a failure: the conversion is not over yet, or
     * a previous read that failed on the bus already consumed the data. */
    rslt = bme68x_get_data(BME68X_FORCED_MODE, data, &n_fields, &g.dev);
    if (rslt != BME68X_OK && rslt != BME68X_W_NO_NEW_DATA)
    {
        set_error(err, err_len, "bme68x_get_data failed");
        return -1;
    }

    if (n_fields == 0)
    {
        if (++g.read_attempts < READ_ATTEMPTS)
        {
            g.ready_at_ns = now + (int64_t)RETRY_DELAY_MS * 1000000LL;
            return 0;
        }

        fprintf(stderr, "bme680: no field available after forced measurement\n");
        g.phase = PHASE_IDLE;
        return 0;
    }

    g.phase = PHASE_IDLE;

    for (i = 0; i < n_fields; i++)
    {
        if (process_measurement(g.measure_ts_ns, &data[i], g.process_data, out, &ready) < 0)
        {
            set_error(err, err_len, "bsec_do_steps_m failed");
            return -1;
        }
    }

    if (++g.samples_since_save >= STATE_SAVE_INTERVAL)
    {
        if (save_state() != BSEC_OK)
            fprintf(stderr, "bme680: state save failed\n");
        g.samples_since_save = 0;
    }

    return ready;
}

int bme680_step(bme680_sample_t *out, char *err, size_t err_len)
{
    int64_t now;

    if (!g.opened)
    {
        set_error(err, err_len, "sensor is not open");
        return -1;
    }

    now = now_ns();

    if (g.phase == PHASE_MEASURING)
        return step_measuring(now, out, err, err_len);

    return step_idle(now, err, err_len);
}

/* --------------------------------------------------------------------- */
/* Open / close                                                           */
/* --------------------------------------------------------------------- */

void bme680_close(void)
{
    if (g.bsec != NULL)
    {
        if (g.opened && save_state() != BSEC_OK)
            fprintf(stderr, "bme680: state save failed\n");

        free(g.bsec);
    }

    memset(&g, 0, sizeof(g));
}

int bme680_is_open(void)
{
    return g.opened;
}

/* Copy a path option into a fixed buffer. Returns 0 on success, -1 when it does not fit. */
static int copy_path(char *dst, const char *src)
{
    size_t len;

    if (src == NULL)
    {
        dst[0] = '\0';
        return 0;
    }

    len = strlen(src);
    if (len >= PATH_MAX_LEN)
        return -1;

    memcpy(dst, src, len + 1);
    return 0;
}

/* Probe the chip id, to tell "nothing there" from "something else there". */
static void explain_init_failure(char *err, size_t err_len)
{
    uint8_t id = 0;
    int ack = (i2c_bus_read_reg(g.i2c_addr, BME68X_REG_CHIP_ID, &id, 1) == 0);

    if (ack)
        set_error(err, err_len, "bme68x_init failed: device at 0x%02x answered with chip id 0x%02x (expected 0x%02x)",
                  (unsigned)g.i2c_addr, (unsigned)id, (unsigned)BME68X_CHIP_ID);
    else
        set_error(err, err_len, "bme68x_init failed: no ACK from 0x%02x", (unsigned)g.i2c_addr);
}

int bme680_open(const bme680_options_t *options, char *err, size_t err_len)
{
    uint8_t config[BSEC_MAX_PROPERTY_BLOB_SIZE];
    uint8_t state[BSEC_MAX_STATE_BLOB_SIZE];
    uint8_t work[BSEC_MAX_WORKBUFFER_SIZE];
    uint32_t n_config;
    uint32_t n_state;
    size_t inst_size;
    bsec_library_return_t status;
    bsec_version_t ver;
    const char *config_file;
    int is_688;

    if (g.opened)
        return 0;

    if (!i2c_bus_is_open())
    {
        set_error(err, err_len, "the I2C bus is not open");
        return -1;
    }

    memset(&g, 0, sizeof(g));
    g.i2c_addr    = options->i2c_address;
    g.temp_offset = options->temp_offset;
    g.op_mode     = BME68X_SLEEP_MODE;

    g.dev.intf     = BME68X_I2C_INTF;
    g.dev.intf_ptr = &g.i2c_addr; /* read by the bus callbacks */
    g.dev.read     = bus_read;
    g.dev.write    = bus_write;
    g.dev.delay_us = delay_us_cb;
    g.dev.amb_temp = 25; /* used by the heater resistance calculation */

    if (bme68x_init(&g.dev) != BME68X_OK)
    {
        explain_init_failure(err, err_len);
        memset(&g, 0, sizeof(g));
        return -1;
    }

    /* A BME688 is the "high gas" variant of the family. What BSEC learned on
     * one sensor must not be given to the other. */
    is_688 = g.dev.variant_id == BME68X_VARIANT_GAS_HIGH;
    config_file = is_688 ? options->config_file_688 : options->config_file;
    fprintf(stderr, "bme680: %s detected\n", is_688 ? "BME688" : "BME680");

    if (copy_path(g.state_file, is_688 ? options->state_file_688 : options->state_file) != 0)
    {
        set_error(err, err_len, "state file path is too long");
        memset(&g, 0, sizeof(g));
        return -1;
    }

    /* BSEC keeps its whole instance state in a caller-provided block. */
    inst_size = bsec_get_instance_size_m();
    if (inst_size == 0)
        inst_size = BSEC_INSTANCE_FALLBACK;

    g.bsec = calloc(1, inst_size);
    if (g.bsec == NULL)
    {
        set_error(err, err_len, "out of memory (BSEC instance: %zu bytes)", inst_size);
        memset(&g, 0, sizeof(g));
        return -1;
    }

    status = bsec_init_m(g.bsec);
    if (status != BSEC_OK)
    {
        set_error(err, err_len, "bsec_init_m failed: %d", (int)status);
        goto fail;
    }

    if (bsec_get_version_m(g.bsec, &ver) == BSEC_OK)
        fprintf(stderr, "bme680: BSEC library %u.%u.%u.%u, instance %zu bytes\n", ver.major, ver.minor,
                ver.major_bugfix, ver.minor_bugfix, inst_size);

    n_config = (config_file != NULL) ? config_load(config_file, config, sizeof(config)) : 0;
    if (n_config != 0)
    {
        status = bsec_set_configuration_m(g.bsec, config, n_config, work, sizeof(work));
        if (status != BSEC_OK)
        {
            set_error(err, err_len,
                      "bsec_set_configuration_m failed: %d (-34 = version mismatch: blob from another release or "
                      "wrong alignment, -35 = feature mismatch: config from another variant, -36 = CRC mismatch: "
                      "truncated or modified blob)",
                      (int)status);
            goto fail;
        }
    }

    n_state = (g.state_file[0] != '\0') ? binary_load(g.state_file, 0, state, sizeof(state)) : 0;
    if (n_state != 0)
    {
        status = bsec_set_state_m(g.bsec, state, n_state, work, sizeof(work));
        if (status != BSEC_OK)
        {
            /* A stale state from another release is harmless: drop it and start
             * from the default internal state. */
            char bad_file[PATH_MAX_LEN + 4];

            fprintf(stderr, "bme680: bsec_set_state_m failed: %d, ignoring %s\n", (int)status, g.state_file);
            /* Kept aside, in case it can still be of use. */
            snprintf(bad_file, sizeof(bad_file), "%s.bad", g.state_file);
            rename(g.state_file, bad_file);
        }
        else
        {
            fprintf(stderr, "bme680: state restored: %u bytes\n", (unsigned)n_state);
        }
    }

    status = bsec_subscribe(BSEC_RATE);
    if (status < 0)
    {
        set_error(err, err_len, "BSEC subscription failed: %d", (int)status);
        goto fail;
    }

    g.opened = 1;
    g.phase  = PHASE_IDLE;
    return 0;

fail:
    free(g.bsec);
    memset(&g, 0, sizeof(g));
    return -1;
}
