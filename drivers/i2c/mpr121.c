/*
 * mpr121 - see mpr121.h.
 *
 * Derived from Adafruit_MPR121.cpp (BSD license, Limor Fried/Ladyada for
 * Adafruit Industries). Register map:
 * https://www.nxp.com/docs/en/data-sheet/MPR121.pdf
 */
#include "mpr121.h"

#include "bcm2835.h"
#include "i2c_bus.h"

/* Device registers. */
enum
{
    MPR121_TOUCHSTATUS_L = 0x00,
    MPR121_FILTDATA_0L   = 0x04,
    MPR121_BASELINE_0    = 0x1E,
    MPR121_MHDR          = 0x2B,
    MPR121_NHDR          = 0x2C,
    MPR121_NCLR          = 0x2D,
    MPR121_FDLR          = 0x2E,
    MPR121_MHDF          = 0x2F,
    MPR121_NHDF          = 0x30,
    MPR121_NCLF          = 0x31,
    MPR121_FDLF          = 0x32,
    MPR121_NHDT          = 0x33,
    MPR121_NCLT          = 0x34,
    MPR121_FDLT          = 0x35,
    MPR121_TOUCHTH_0     = 0x41,
    MPR121_RELEASETH_0   = 0x42,
    MPR121_DEBOUNCE      = 0x5B,
    MPR121_CONFIG1       = 0x5C,
    MPR121_CONFIG2       = 0x5D,
    MPR121_ECR           = 0x5E,
    MPR121_AUTOCONFIG0   = 0x7B,
    MPR121_UPLIMIT       = 0x7D,
    MPR121_LOWLIMIT      = 0x7E,
    MPR121_TARGETLIMIT   = 0x7F,
    MPR121_SOFTRESET     = 0x80
};

/* Value of CONFIG2 after a reset: how begin() recognises an MPR121. */
#define MPR121_CONFIG2_RESET_VALUE 0x24

/* Value written to SOFTRESET to reset the chip. */
#define MPR121_SOFTRESET_MAGIC 0x63

/* ECR: baseline tracking on (CL = 10), proximity off, all 12 electrodes running. */
#define MPR121_ECR_RUN (0x80 | MPR121_CHANNEL_COUNT)

static uint8_t g_addr = MPR121_I2CADDR_DEFAULT;

/* --------------------------------------------------------------------- */
/* Register access                                                        */
/* --------------------------------------------------------------------- */

static int read8(uint8_t reg, uint8_t *value)
{
    return i2c_bus_read_reg(g_addr, reg, value, 1);
}

/* 16-bit registers are transmitted low byte first. */
static int read16(uint8_t reg, uint16_t *value)
{
    uint8_t raw[2];

    if (i2c_bus_read_reg(g_addr, reg, raw, 2) != 0)
        return -1;

    *value = (uint16_t)(raw[0] | (raw[1] << 8));
    return 0;
}

/*
 * Write one register.
 *
 * The MPR121 only accepts writes to most registers while it is stopped (ECR
 * cleared), so ECR is saved, cleared, restored around the write. ECR itself and
 * the GPIO registers 0x73..0x7A can be written while running.
 */
static int write_reg(uint8_t reg, uint8_t value)
{
    uint8_t buf[2];
    uint8_t ecr_backup = 0;
    int stop_required = !(reg == MPR121_ECR || (reg >= 0x73 && reg <= 0x7A));

    if (stop_required)
    {
        if (read8(MPR121_ECR, &ecr_backup) != 0)
            return -1;

        buf[0] = MPR121_ECR;
        buf[1] = 0x00;
        if (i2c_bus_write(g_addr, buf, 2) != 0)
            return -1;
    }

    buf[0] = reg;
    buf[1] = value;
    if (i2c_bus_write(g_addr, buf, 2) != 0)
        return -1;

    if (stop_required)
    {
        buf[0] = MPR121_ECR;
        buf[1] = ecr_backup;
        if (i2c_bus_write(g_addr, buf, 2) != 0)
            return -1;
    }

    return 0;
}

/* --------------------------------------------------------------------- */
/* Configuration                                                          */
/* --------------------------------------------------------------------- */

/*
 * Enable or disable the autoconfig option: when enabled, the chip searches by
 * itself the charging parameters of every enabled pad, each time it goes from
 * Stop mode to Run mode.
 * Settings: https://www.nxp.com/docs/en/application-note/AN3889.pdf
 */
static int set_autoconfig(int autoconfig)
{
    if (!autoconfig)
        /* Only disable ACE (auto-configuration), keep ARE (auto-reconfiguration). */
        return write_reg(MPR121_AUTOCONFIG0, 0x0A);

    /* FFI = 6 samples (default), BVA = same as CL in ECR, ARE and ACE enabled. */
    if (write_reg(MPR121_AUTOCONFIG0, 0x0B) != 0)
        return -1;

    /* Limits for Vdd = 3.3 V: UPLIMIT = ((Vdd - 0.7) / Vdd) * 256,
     * TARGETLIMIT = UPLIMIT * 0.9, LOWLIMIT = UPLIMIT * 0.65. */
    if (write_reg(MPR121_UPLIMIT, 200) != 0)
        return -1;
    if (write_reg(MPR121_TARGETLIMIT, 180) != 0)
        return -1;
    return write_reg(MPR121_LOWLIMIT, 130);
}

int mpr121_set_thresholds(uint8_t touch, uint8_t release)
{
    uint8_t i;

    for (i = 0; i < MPR121_CHANNEL_COUNT; i++)
    {
        if (write_reg((uint8_t)(MPR121_TOUCHTH_0 + 2 * i), touch) != 0)
            return -1;
        if (write_reg((uint8_t)(MPR121_RELEASETH_0 + 2 * i), release) != 0)
            return -1;
    }

    return 0;
}

int mpr121_begin(uint8_t addr, uint8_t touch_threshold, uint8_t release_threshold, int autoconfig)
{
    uint8_t config2 = 0;

    g_addr = addr;

    /* Soft reset, then stop the chip (ECR = 0) to be able to configure it. The
     * chip may NACK while it resets: those two results are ignored on purpose,
     * the CONFIG2 check below is what tells whether an MPR121 is really there. */
    (void)write_reg(MPR121_SOFTRESET, MPR121_SOFTRESET_MAGIC);
    bcm2835_delay(1);
    (void)write_reg(MPR121_ECR, 0x00);

    if (read8(MPR121_CONFIG2, &config2) != 0 || config2 != MPR121_CONFIG2_RESET_VALUE)
        return -1;

    if (mpr121_set_thresholds(touch_threshold, release_threshold) != 0)
        return -1;

    /* Baseline filtering: rising (R), falling (F) and touched (T) cases. */
    if (write_reg(MPR121_MHDR, 0x01) != 0 || write_reg(MPR121_NHDR, 0x01) != 0 ||
        write_reg(MPR121_NCLR, 0x0E) != 0 || write_reg(MPR121_FDLR, 0x00) != 0 ||
        write_reg(MPR121_MHDF, 0x01) != 0 || write_reg(MPR121_NHDF, 0x05) != 0 ||
        write_reg(MPR121_NCLF, 0x01) != 0 || write_reg(MPR121_FDLF, 0x00) != 0 ||
        write_reg(MPR121_NHDT, 0x00) != 0 || write_reg(MPR121_NCLT, 0x00) != 0 ||
        write_reg(MPR121_FDLT, 0x00) != 0)
        return -1;

    if (write_reg(MPR121_DEBOUNCE, 0) != 0)
        return -1;
    if (write_reg(MPR121_CONFIG1, 0x10) != 0) /* default, 16 uA charge current */
        return -1;
    if (write_reg(MPR121_CONFIG2, 0x20) != 0) /* 0.5 us encoding, 1 ms period */
        return -1;

    if (set_autoconfig(autoconfig) != 0)
        return -1;

    /* Start sensing. */
    return write_reg(MPR121_ECR, MPR121_ECR_RUN);
}

/* --------------------------------------------------------------------- */
/* Measurements                                                           */
/* --------------------------------------------------------------------- */

int mpr121_touched(void)
{
    uint16_t status;

    if (read16(MPR121_TOUCHSTATUS_L, &status) != 0)
        return -1;

    return status & 0x0FFF;
}

int mpr121_filtered_data(uint8_t channel)
{
    uint16_t value;

    if (channel >= MPR121_CHANNEL_COUNT || read16((uint8_t)(MPR121_FILTDATA_0L + channel * 2), &value) != 0)
        return -1;

    return value;
}

int mpr121_baseline_data(uint8_t channel)
{
    uint8_t value;

    if (channel >= MPR121_CHANNEL_COUNT || read8((uint8_t)(MPR121_BASELINE_0 + channel), &value) != 0)
        return -1;

    return value << 2;
}
