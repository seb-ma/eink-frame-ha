/*
 * at42qt2120 - driver for the Microchip AT42QT2120 12-channel capacitive touch
 * controller, on top of the shared I2C bus (i2c_bus.h). Used by the board in
 * hardware/, in place of the MPR121 module of the former eInkFrame board.
 *
 * Datasheet (Atmel 9634E): https://ww1.microchip.com/downloads/en/devicedoc/doc9634.pdf
 *
 * One controller only. The bus must have been opened with i2c_bus_open().
 */
#ifndef AT42QT2120_H
#define AT42QT2120_H

#include <stdint.h>

#define AT42QT2120_I2CADDR       0x1C /* fixed by the chip */
#define AT42QT2120_CHANNEL_COUNT   12

/*
 * Check the chip, reset it, then write the settings: every key in the same
 * adjacent key suppression group (only the strongest one reports a touch) and
 * the given detection threshold. Blocks for about 250 ms.
 *
 * threshold  counts above the reference for a key to be touched, 1..255
 *
 * return  0 on success, -1 when no AT42QT2120 answers or a write failed
 */
int at42qt2120_begin(uint8_t threshold);

/*
 * Read the touch status of all channels.
 *
 * return  a 12-bit mask (bit n set = channel n touched), 0 while the chip is
 *         calibrating, or -1 on bus error
 */
int at42qt2120_touched(void);

#endif /* AT42QT2120_H */
