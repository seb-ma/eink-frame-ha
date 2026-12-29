/*
 * at42qt2120 - see at42qt2120.h.
 */
#include "at42qt2120.h"

#include <string.h>

#include "bcm2835.h"
#include "i2c_bus.h"

/* Device registers. */
enum
{
    REG_CHIP_ID          = 0,
    REG_DETECTION_STATUS = 2,  /* followed by the two key status bytes */
    REG_RESET            = 7,
    REG_DETECT_THRESHOLD = 16, /* one per key */
    REG_KEY_CONTROL      = 28  /* one per key */
};

#define CHIP_ID                0x3E
#define STATUS_CALIBRATE       0x80
#define KEY_CONTROL_AKS_GROUP1 0x04

/* The chip does not acknowledge for about 200 ms after a soft reset. */
#define RESET_DELAY_MS 250

static int read_regs(uint8_t reg, uint8_t *data, uint32_t len)
{
    return i2c_bus_read_reg(AT42QT2120_I2CADDR, reg, data, len);
}

/* Write the same value into the register of every key (auto-incremented). */
static int write_all_keys(uint8_t first_reg, uint8_t value)
{
    uint8_t buf[1 + AT42QT2120_CHANNEL_COUNT];

    buf[0] = first_reg;
    memset(buf + 1, value, AT42QT2120_CHANNEL_COUNT);
    return i2c_bus_write(AT42QT2120_I2CADDR, buf, sizeof(buf));
}

static int is_present(void)
{
    uint8_t id = 0;

    return read_regs(REG_CHIP_ID, &id, 1) == 0 && id == CHIP_ID;
}

int at42qt2120_begin(uint8_t threshold)
{
    const uint8_t reset[2] = {REG_RESET, 1};

    /* A threshold of 0 would leave a key touched for ever. */
    if (threshold == 0 || !is_present())
        return -1;

    /* Start from the power-on defaults, whatever a former run left. */
    if (i2c_bus_write(AT42QT2120_I2CADDR, reset, sizeof(reset)) != 0)
        return -1;
    bcm2835_delay(RESET_DELAY_MS);

    if (!is_present())
        return -1;
    if (write_all_keys(REG_KEY_CONTROL, KEY_CONTROL_AKS_GROUP1) != 0)
        return -1;
    return write_all_keys(REG_DETECT_THRESHOLD, threshold);
}

int at42qt2120_touched(void)
{
    uint8_t status[3]; /* detection status, keys 0-7, keys 8-11 */

    if (read_regs(REG_DETECTION_STATUS, status, sizeof(status)) != 0)
        return -1;

    if (status[0] & STATUS_CALIBRATE)
        return 0;

    return status[1] | ((status[2] & 0x0F) << 8);
}
