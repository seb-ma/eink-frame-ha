/*
 * i2c_bus - the one and only owner of the Raspberry Pi I2C bus (BSC1).
 *
 * Every I2C device of the application (MPR121 touch pads, BME680 sensor...) goes
 * through this module. The BCM283x peripheral has a single slave-address register
 * and no arbitration: two programs (or two threads) talking to it at the same
 * time corrupt each other's transactions. That is why the whole application now
 * runs on ONE bus owner, and why each transfer below reprograms the slave
 * address before starting: devices can be interleaved freely, as long as they
 * are all driven by the thread that opened the bus.
 *
 * The transport is bcm2835 (direct register access) rather than the kernel
 * i2c-dev driver: it gives real repeated-start transactions on multi-byte
 * register reads. It requires root (or CAP_SYS_RAWIO).
 *
 * NOT thread-safe: call every function from the thread that called
 * i2c_bus_open().
 */
#ifndef I2C_BUS_H
#define I2C_BUS_H

#include <stddef.h>
#include <stdint.h>

/* Clock of the bus, in Hz. 400 kHz is the "fast mode" both devices support. */
#define I2C_BUS_BAUDRATE 400000u

/* Fastest core clock of the Raspberry Pi Zero 2 W, which the bus clock derives
 * from. bcm2835 assumes 250 MHz, which would run the bus at 640 kHz here. */
#define I2C_BUS_CORE_HZ 400000000u

/*
 * Map the peripherals and activate BSC1 (GPIO 2/3, the /dev/i2c-1 pins).
 * Opening an already open bus is a no-op.
 *
 * err / err_len : buffer receiving a human readable reason on failure
 *
 * return  0 on success, -1 on failure
 */
int i2c_bus_open(char *err, size_t err_len);

/* Release BSC1 and unmap the peripherals. Safe to call on a closed bus. */
void i2c_bus_close(void);

/* Tell whether i2c_bus_open() succeeded and the bus is still open. */
int i2c_bus_is_open(void);

/*
 * Write `len` bytes (typically: register address followed by the payload) to the
 * device at `addr`, as a single START ... STOP transaction.
 *
 * return  0 on success, -1 on failure (bus closed, NACK, timeout...)
 */
int i2c_bus_write(uint8_t addr, const uint8_t *data, uint32_t len);

/*
 * Read `len` bytes starting at register `reg` of the device at `addr`:
 * write the register address, repeated START, then read.
 *
 * return  0 on success, -1 on failure
 */
int i2c_bus_read_reg(uint8_t addr, uint8_t reg, uint8_t *data, uint32_t len);

#endif /* I2C_BUS_H */
