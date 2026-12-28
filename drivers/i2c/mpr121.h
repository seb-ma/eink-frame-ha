/*
 * mpr121 - driver for the NXP MPR121 12-channel capacitive touch sensor,
 * on top of the shared I2C bus (i2c_bus.h).
 *
 * Derived from Adafruit_MPR121 (https://github.com/adafruit/Adafruit_MPR121),
 * written by Limor Fried/Ladyada for Adafruit Industries, BSD license: all text
 * of the original copyright notice must be included in any redistribution.
 *
 * Only one MPR121 is supported (its address is kept in module state). The bus
 * must have been opened with i2c_bus_open() beforehand.
 */
#ifndef MPR121_H
#define MPR121_H

#include <stdint.h>

#define MPR121_I2CADDR_DEFAULT         0x5A /* default I2C address */
#define MPR121_TOUCH_THRESHOLD_DEFAULT   12 /* default touch threshold */
#define MPR121_RELEASE_THRESHOLD_DEFAULT  6 /* default release threshold */
#define MPR121_CHANNEL_COUNT             12 /* usable electrodes */

/*
 * Reset the device and write the default settings.
 *
 * addr               I2C address of the device
 * touch_threshold    touch detection threshold, deviation from baseline
 * release_threshold  release detection threshold, deviation from baseline
 * autoconfig         non-zero to let the chip tune charge current/time itself
 *
 * return  0 on success, -1 when the device does not answer or is not an MPR121
 */
int mpr121_begin(uint8_t addr, uint8_t touch_threshold, uint8_t release_threshold, int autoconfig);

/*
 * Read the touch status of all channels.
 *
 * return  a 12-bit mask (bit n set = channel n touched), or -1 on bus error
 */
int mpr121_touched(void);

/*
 * Read the 10-bit filtered capacitance of a channel.
 *
 * return  the value, or -1 on bus error or invalid channel
 */
int mpr121_filtered_data(uint8_t channel);

/*
 * Read the baseline of a channel, as a 10-bit value (the chip only exposes the
 * 8 high bits, so the low two are always 0).
 *
 * return  the value, or -1 on bus error or invalid channel
 */
int mpr121_baseline_data(uint8_t channel);

/*
 * Set the touch and release thresholds of every channel. A threshold is a
 * deviation from the baseline, so it stays valid when the baseline drifts.
 * Typically touch > release, to get hysteresis.
 *
 * return  0 on success, -1 on bus error
 */
int mpr121_set_thresholds(uint8_t touch, uint8_t release);

#endif /* MPR121_H */
