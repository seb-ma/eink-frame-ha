# Hardware

Carrier board for a Raspberry Pi Zero 2 W, a Waveshare 7.8" e-paper display with its IT8951 driver HAT, 12 touch keys and a BME688 air-quality sensor.

It replaces the [eInkFrame](https://github.com/seb-ma/eInkFrame) board and its breakout modules. It only has holes for the Raspberry Pi, the HAT and the four frame screws.

The `User.Drawings` layer shows the areas to keep free: the Pi Zero power plug and its cable, the SD card and the display flat cable.

> **Not yet built.** No board has been manufactured or tested. The software has a driver for the AT42QT2120, only tried against a simulated chip. To check on the first board:
>
> - the chip answers reliably: the Raspberry I2C controller mishandles clock stretching;
> - the detection threshold (`touchPad.keyThreshold` in `config.json`);
> - each turn button shows the expected dashboard.

## Views

3D renders from KiCad. The display and frame are a simplified model.

| With the display (exploded)                                                   | Front of the frame                                    |
| ----------------------------------------------------------------------------- | ----------------------------------------------------- |
| ![Exploded view: frame and display above the board](images/view-exploded.png) | ![Front of the framed display](images/view-front.png) |

| Without the display                                                        | Board alone                          |
| -------------------------------------------------------------------------- | ------------------------------------ |
| ![Board with the Raspberry Pi and the HAT](images/view-without-screen.png) | ![Bare board](images/view-board.png) |

## Files

| File                                    | Content                                 |
| --------------------------------------- | --------------------------------------- |
| `eink-frame-ha.kicad_sch`, `.kicad_pcb` | KiCad 10 project                        |
| `fab/eink-frame-ha-gerbers.zip`         | Gerber and drill files                  |
| `fab/bom.csv`                           | Soldered components                     |
| `fab/positions.csv`                     | Component positions for assembly        |
| `make_fab.py`                           | Regenerates `fab/` after a board change |

## Touch keys

Each terminal takes three consecutive channels of the AT42QT2120, in the order that keeps the tracks from crossing. The software maps channels to dashboards.

| Terminal | Position (component side) | Pin 1 | Pin 2 | Pin 3 |
| -------- | ------------------------- | ----- | ----- | ----- |
| J3       | top left                  | 8     | 7     | 6     |
| J4       | bottom left               | 5     | 4     | 3     |
| J5       | bottom right              | 1     | 0     | 2     |
| J6       | top right                 | 9     | 10    | 11    |

## Ordering the board

- 2 layers, 1.6 mm, FR-4, about 192 × 128 mm, any finish. ENIG (gold) is preferable for the sensor's 0.8 mm pitch LGA package.
- Smallest features: 0.2 mm clearance, 0.25 mm track, 0.3 mm via hole, 1.2 mm milled slots around the sensor.
- All 16 components are surface-mounted on the top side, which faces the inside of the frame.

### Assembly (JLCPCB)

Upload the Gerber archive, then `bom.csv` and `positions.csv`.

- Choose **Standard** assembly: the BME688 is not accepted by the Economic option. The board has no fiducials, so let the factory add rails or fiducials.
- J1 (Raspberry socket) and J3–J6 (terminals) have no LCSC number: none was found. Either source them through the factory's global sourcing service, or solder these 5 parts yourself.
- **Check every part in the placement preview**, especially rotation and pin 1 of U1, U2 and the connectors. Rotations come from KiCad and the factory may use other conventions.
- Stock was not checked. Verify it before ordering.
- BME688: do not wash the board and keep flux, glue and coating away from the sensor opening.

## Other parts

| Part                                                                           | Reference (Mouser)      | Qty       |
| ------------------------------------------------------------------------------ | ----------------------- | --------- |
| Raspberry Pi Zero 2 W with soldered 2×20 header, SD card, power supply         |                         | 1         |
| Waveshare 7.8" e-paper HAT kit (panel, adapter, flat cable, IT8951 driver HAT) |                         | 1         |
| Display cable: JST PH lead crimped at both ends, 152 mm, 24 AWG                | ASPHSPH24K152 (DigiKey) | 8         |
| Display cable: JST PH 8-way housing                                            | PHR-8                   | 2         |
| M2.5 standoff 10 mm (Raspberry)                                                | 761-M2105-2545-AL       | 4         |
| M2.5 standoff 18 mm (IT8951 HAT)                                               | 761-M2113-2545-AL       | 4         |
| M2.5 nut                                                                       | 144-04M025045HN         | 8         |
| M2.5 screw                                                                     | 534-29300               | 8         |
| Photo frame, inner size 173.8 × 127.6 mm, border ≥ 10 mm wide and ≥ 12 mm deep |                         | 1         |
| M3 insert                                                                      | 153-PFLA-M3-2           | 4         |
| M3 standoff, 23 mm (adjust to the frame depth)                                 | 761-M2115-3005-SS       | 4         |
| M3 screw                                                                       | 534-9191-3              | 4         |
| Frame turn button, used as touch key                                           |                         | up to 12  |
| Ring terminal                                                                  | 571-151439              | 1 per key |
| Wire, 24 AWG                                                                   | 650-100G0111-0.25-0     | as needed |

### Display cable

The HAT kit normally comes with a cable ending in single-pin sockets, not in a second JST PH plug. J2 has the same pin order as the HAT connector:

| Pin    | 1   | 2   | 3    | 4    | 5   | 6   | 7   | 8    |
| ------ | --- | --- | ---- | ---- | --- | --- | --- | ---- |
| Signal | 5V  | GND | MISO | MOSI | SCK | CS  | RST | HRDY |

Build the cable by inserting each lead into the same cavity number of both PHR-8 housings. Ready-made cables also exist, in straight and reversed versions. In both cases, **before powering up, check with a multimeter** that 5 V and GND of J2 reach the pins marked 5V and GND on the HAT.

Mount the HAT with its JST PH connector facing the outer edge of the board, away from J2: this way the display flat cable is not twisted. The 8-wire cable runs under the HAT back to J2, so allow 10 to 15 cm.

Set the HAT interface switch to SPI, and do not plug or unplug the display while powered.
