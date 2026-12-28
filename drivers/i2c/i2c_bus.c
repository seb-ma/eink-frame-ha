/*
 * i2c_bus - see i2c_bus.h.
 */
#include "i2c_bus.h"

#include <stdio.h>

#include "bcm2835.h"

/* Largest transfer accepted. BSC DLEN is 16-bit, so the hardware limit is 65535;
 * the 16-byte FIFO is only a staging buffer drained as bytes arrive. The longest
 * transfer actually used is a BME68x burst read: BME68X_LEN_FIELD * 3 = 51 bytes. */
#define I2C_BUS_XFER_MAX 64u

static int g_open = 0;

/* A read that ends before all its bytes arrived is done again. */
#define READ_ATTEMPTS   3
#define IDLE_STEP_US    100u
#define IDLE_TIMEOUT_US 10000u

/* Say why a transaction failed: the callers only report which operation did. */
static int check_reason(uint8_t reason, const char *operation, uint8_t addr)
{
    const char *cause;

    switch (reason)
    {
        case BCM2835_I2C_REASON_OK:
            return 0;
        case BCM2835_I2C_REASON_ERROR_NACK:
            cause = "NACK, the device did not acknowledge";
            break;
        case BCM2835_I2C_REASON_ERROR_CLKT:
            cause = "clock stretch timeout";
            break;
        case BCM2835_I2C_REASON_ERROR_DATA:
            cause = "incomplete transfer";
            break;
        case BCM2835_I2C_REASON_ERROR_TIMEOUT:
            cause = "timeout";
            break;
        default:
            cause = "unknown reason";
            break;
    }

    fprintf(stderr, "i2c: %s at 0x%02x failed: %s (0x%02x)\n", operation, (unsigned)addr, cause, (unsigned)reason);
    return -1;
}

int i2c_bus_open(char *err, size_t err_len)
{
    if (g_open)
        return 0;

    if (!bcm2835_init())
    {
        snprintf(err, err_len, "bcm2835_init() failed (root or CAP_SYS_RAWIO required)");
        return -1;
    }

    /* Returns 0 when BSC1 could not be mapped; writing to a MAP_FAILED pointer
     * afterwards is an immediate SIGSEGV. */
    if (!bcm2835_i2c_begin())
    {
        snprintf(err, err_len, "bcm2835_i2c_begin() failed (BSC1 unavailable)");
        bcm2835_close();
        return -1;
    }

    bcm2835_i2c_setClockDivider(I2C_BUS_CORE_HZ / I2C_BUS_BAUDRATE);
    g_open = 1;
    return 0;
}

void i2c_bus_close(void)
{
    if (!g_open)
        return;

    bcm2835_i2c_end();
    bcm2835_close();
    g_open = 0;
}

int i2c_bus_is_open(void)
{
    return g_open;
}

int i2c_bus_write(uint8_t addr, const uint8_t *data, uint32_t len)
{
    if (!g_open || data == NULL || len == 0 || len > I2C_BUS_XFER_MAX)
        return -1;

    bcm2835_i2c_setSlaveAddress(addr);

    return check_reason(bcm2835_i2c_write((const char *)data, len), "write", addr);
}

/* Wait, for a bounded time, until the controller is done with the last transfer. */
static void wait_idle(void)
{
    unsigned waited_us;

    for (waited_us = 0; waited_us < IDLE_TIMEOUT_US; waited_us += IDLE_STEP_US)
    {
        if (!(bcm2835_peri_read(bcm2835_bsc1 + BCM2835_BSC_S / 4) & BCM2835_BSC_S_TA))
            return;
        bcm2835_delayMicroseconds(IDLE_STEP_US);
    }
}

int i2c_bus_read_reg(uint8_t addr, uint8_t reg, uint8_t *data, uint32_t len)
{
    char reg_byte = (char)reg;
    uint8_t reason;
    int attempt;

    if (!g_open || data == NULL || len == 0 || len > 0xFFFFu)
        return -1;

    bcm2835_i2c_setSlaveAddress(addr);

    for (attempt = 1;; attempt++)
    {
        reason = bcm2835_i2c_read_register_rs(&reg_byte, (char *)data, len);
        if (reason != BCM2835_I2C_REASON_ERROR_DATA || attempt == READ_ATTEMPTS)
            break;
        /* The controller may still be receiving the abandoned transfer. */
        wait_idle();
    }

    return check_reason(reason, "read", addr);
}
