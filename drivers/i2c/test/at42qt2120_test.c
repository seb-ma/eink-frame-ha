/*
 * at42qt2120 against a simulated chip: this file stands in for i2c_bus.c and
 * for the delay of bcm2835. Run with `deno task test:drivers`.
 *
 * It checks the driver against the register map of the datasheet as modelled
 * here, not against a real chip.
 */
#include <stdio.h>
#include <string.h>

#include "at42qt2120.h"
#include "bcm2835.h"
#include "i2c_bus.h"

static struct
{
    uint8_t  regs[100];
    int      present;
    unsigned busy_ms;    /* no acknowledge for that long, after a reset */
    unsigned resets;
} chip;

static int failures;

#define CHECK(condition)                                                \
    do                                                                  \
    {                                                                   \
        if (!(condition))                                               \
        {                                                               \
            fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #condition); \
            failures++;                                                 \
        }                                                               \
    } while (0)

static void power_on(void)
{
    memset(chip.regs, 0, sizeof(chip.regs));
    chip.regs[0] = 0x3E;
    memset(chip.regs + 16, 10, 12); /* default thresholds */
}

void bcm2835_delay(unsigned int millis)
{
    chip.busy_ms = millis >= chip.busy_ms ? 0 : chip.busy_ms - millis;
}

int i2c_bus_write(uint8_t addr, const uint8_t *data, uint32_t len)
{
    uint32_t i;

    if (!chip.present || chip.busy_ms || addr != 0x1C || len < 2)
        return -1;
    if (data[0] == 7 && data[1] != 0)
    {
        power_on();
        chip.busy_ms = 200;
        chip.resets++;
        return 0;
    }
    for (i = 1; i < len; i++)
        chip.regs[data[0] + i - 1] = data[i];
    return 0;
}

int i2c_bus_read_reg(uint8_t addr, uint8_t reg, uint8_t *data, uint32_t len)
{
    if (!chip.present || chip.busy_ms || addr != 0x1C || reg + len > sizeof(chip.regs))
        return -1;
    memcpy(data, chip.regs + reg, len);
    return 0;
}

int main(void)
{
    int key;

    /* No chip on the bus, or another one at the same address. */
    CHECK(at42qt2120_begin(10) == -1);
    CHECK(at42qt2120_touched() == -1);
    chip.present = 1;
    chip.regs[0] = 0x42;
    CHECK(at42qt2120_begin(10) == -1);
    CHECK(chip.resets == 0);

    power_on();
    CHECK(at42qt2120_begin(0) == -1);
    CHECK(at42qt2120_begin(17) == 0);
    CHECK(chip.resets == 1);
    for (key = 0; key < 12; key++)
    {
        CHECK(chip.regs[16 + key] == 17);
        CHECK(chip.regs[28 + key] == 0x04);
    }
    CHECK(chip.regs[40] == 0); /* nothing written past the last key */

    CHECK(at42qt2120_touched() == 0);
    chip.regs[3] = 0x81; /* keys 0 and 7 */
    chip.regs[4] = 0xF9; /* keys 8 and 11, plus reserved bits */
    CHECK(at42qt2120_touched() == 0x981);
    chip.regs[2] = 0x80; /* calibrating: the key bits mean nothing */
    CHECK(at42qt2120_touched() == 0);

    if (failures == 0)
        puts("at42qt2120: all checks passed");
    return failures != 0;
}
