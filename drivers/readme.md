# Native drivers

Two N-API addons, both built by `deno task build` (see [binding.gyp](../binding.gyp)).

| Addon      | Sources                                  | Role                                                     |
| ---------- | ---------------------------------------- | -------------------------------------------------------- |
| `spi.node` | [spi.cc](spi.cc), [bcm2835.c](bcm2835.c) | SPI + GPIO access to the IT8951 e-ink controller         |
| `i2c.node` | [i2c/](i2c/)                             | I2C bus: touch controller and BME68x sensor (Bosch BSEC) |

[i2c/](i2c/) is layered, from the hardware up:

- `i2c_bus.c`: **the only code touching the I2C bus**. The BCM283x controller cannot arbitrate between two masters, so every device goes through it.
- `bme680_bsec.c`: BSEC state machine, driven by `bme680_step()` without ever blocking.
- `mpr121.c` (derived from Adafruit's) and `at42qt2120.c`: the two touch controllers.
- `i2c_addon.cc`: the JavaScript bindings.

`deno task test:drivers` runs the AT42QT2120 driver against a simulated bus (needs gcc, no hardware).

Sources from:

- Adafruit MPR121: https://github.com/adafruit/Adafruit_MPR121
- bcm2835: http://www.airspayce.com/mikem/bcm2835/ (modified: `bcm2835_i2c_read_register_rs` gives up after 100 ms instead of polling forever)
- spi (using bcm2835): https://github.com/gnzzz/IT8951/tree/master/src
- Bosch BSEC and the bme68x driver: https://www.bosch-sensortec.com/software-tools/software/bme680-software-bsec/
