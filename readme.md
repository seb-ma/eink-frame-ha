# eInkFrame with Home Assistant dashboard

This application displays a [Home Assistant](https://www.home-assistant.io/) dashboard on a eInk display (driver it8951) connected to a Raspberry.

This is only the software part.\
Two boards are supported, and told apart at run time:

| Board                                                 | Touch controller | Air-quality sensor |
| ----------------------------------------------------- | ---------------- | ------------------ |
| [eInkFrame](https://github.com/seb-ma/eInkFrame)      | MPR121           | BME680             |
| [hardware/](hardware/README.md) (not built or tested) | AT42QT2120       | BME688             |

## How it works

One process (Deno) does everything: it shows the dashboard on the e-ink panel, reads the touch pads and the air-quality sensor, and serves the sensor values over HTTP.
There is no separate sensor program or temporary file any more: the two I2C devices (touch controller and air-quality sensor) are handled by the same loop, because the Raspberry I2C controller cannot arbitrate between two programs.

### Display pipeline

1. **Capture**: a headless Chromium (puppeteer) opens the Home Assistant dashboard, logs in with the token, applies language, theme and zoom, then takes a screenshot at the panel resolution. [sharp](https://sharp.pixelplumbing.com/) converts it to 8-bit grayscale.
2. **Diff**: the capture is compared, in 4x4 blocks, with what the panel currently shows. Neighbouring changed blocks are grouped into rectangles; rectangles close to each other are merged, and their number is capped.
3. **Waveform choice**: each rectangle is refreshed with the cheapest waveform that renders it correctly: DU4 (fast, 4 gray levels) for simple black-and-white content, GL16 or GC16 (slow, 16 levels) for the rest. A flashing full GC16 refresh is forced every 10 captures to wipe ghosting, and when more than half of the screen changed.
4. **Panel update**: pixels are packed for the chosen waveform and sent to the IT8951 controller over SPI, rectangle by rectangle.
5. **Fast zones**: a full capture takes tens of seconds on a Raspberry Pi. Small zones that keep changing (a clock for example) are therefore polled between two full captures, with a capture clipped to the zone only.

### Touch pads

The pads are polled every 100 ms, from the MPR121 or, when none answers, from the AT42QT2120. On the latter, only one pad of the twelve reports a touch at a time (adjacent key suppression), and its channels are renumbered so that a given place of the frame keeps the same pad number on both boards. Pad _n_ shows the *n*th path of `dashboardPath`. Pressing a pad cancels the capture in progress (it would show a page that is being left), navigates to the new dashboard and starts again from a full refresh. Several presses in a row (300 ms) are merged and only the last one is acted on.

### Air-quality sensor

The BME680 or BME688 is read with Bosch's BSEC library, which computes the IAQ index, the CO2 and VOC equivalents and compensated temperature and humidity. The latest values are served by the HTTP API (see below), so a Home Assistant sensor can poll them.
BSEC learns its calibration over several days: its state is saved in `data/bsec_iaq.state` (every ~1 hour and on shutdown) and restored at the next start. Do not delete this folder.

### Robustness

- Every operation that can hang (page load, screenshot, panel refresh) has a deadline. After a timeout the browser tab is rebuilt, then Chromium itself if that is not enough.
- If the I2C bus or a device is missing, the dashboards are still displayed; the application retries the device every 30 s.
- Chromium is restarted at the next full capture once it is 12 h old (`EINK_BROWSER_MAX_AGE_MS`, `0` disables): a Home Assistant tab left open for a day exhausts the RAM of a Pi Zero 2 W and freezes the whole board (SSH, panel and sensor API).
- The panel is erased (INIT waveform, a ~2 s flash) before the first forced full refresh once the last erasure is 1 h old (`EINK_PANEL_WIPE_MS`, `0` disables): without it the white background slowly turns light gray.
- Under systemd with `WatchdogSec`, the application reports that it is alive: a frozen process (blocked event loop) is killed and restarted.
- On `SIGINT`/`SIGTERM` the panel is blanked and Chromium is killed before exiting.

## Installation

### OS installation

Download DietPi : https://dietpi.com/#downloadinfo
Flash SD card with Balena Etcher
Configure wifi (files dietpi.txt and dietpi-wifi.txt)

- Set auto-update: CONFIG_CHECK_APT_UPDATES=2
- Configure locale: AUTO_SETUP_LOCALE=fr_FR.UTF-8
- Configure keyboard: AUTO_SETUP_KEYBOARD_LAYOUT=fr
- Define timezone: AUTO_SETUP_TIMEZONE=Europe/Paris

#### First connection

Connected with `ssh`
Configure: activate SPI, I2C

### Needed applications

As `root` user:

```sh
apt-get -y install build-essential libi2c-dev unzip fonts-noto-color-emoji
curl -fsSL https://deno.land/install.sh | sh
```

To update Deno later, run `deno upgrade` (the project tasks only update the dependencies).

`fonts-noto-color-emoji` lets Chromium draw the emojis of the dashboard (flags in calendar events for example): without it, they show as crossed boxes. If the application is already running, restart it after installing the font.

Install optimized version of needed applications

Run `dietpi-software` and install:

- chromium
- git
- node-js

_Note: nodejs is needed (in addition of deno) due to gyp compilation_

### Build eInkFrame drivers

#### Prerequisites

Download the [BSEC software package from Bosch](https://www.bosch-sensortec.com/bst/products/all_products/bsec) and put it into ./third-party folder, then unpack it.

The BSEC architecture and configuration default to a Raspberry Pi 4 (`RaspberryPi/PiFour_Armv8`, `bme680_iaq_33v_3s_4d` for a BME680, `bme688_iaq_33v_3s_4d` for a BME688, changed with `BSEC_CONFIG` and `BSEC_CONFIG_688`).
Override them when building if needed: `BSEC_DIR`, `BSEC_ARCH`, `BSEC_CONFIG` (environment variables read by [binding.gyp](binding.gyp)).

#### Configure and compile

```sh
cd
git clone https://github.com/seb-ma/eink-frame-ha
cd eink-frame-ha
deno task build
```

This builds `build/Release/spi.node` and `build/Release/i2c.node`.

### Configure

Copy [config.json.sample](config.json.sample) to `config.json` and set the variables and the authentication to Home Assistant.

| Key                                      | Default                            | Meaning                                                                                                                |
| ---------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `mock`                                   | `false`                            | Run without hardware (no panel, no I2C): areas are written as PNG files in `/tmp`                                      |
| `vcomEink`                               | required                           | VCOM of the panel, as printed on its flat cable                                                                        |
| `delayInSec`                             | `60`                               | Period between two refresh requests. Set it to about 5 to let the small zones (clock...) refresh between full captures |
| `fullRefreshIntervalSec`                 | `60`                               | Period between two full captures of the dashboard                                                                      |
| `homeAssistantUrl`, `homeAssistantToken` | required                           | Home Assistant and its long-lived token                                                                                |
| `dashboardPath`                          | required                           | One path, or a list: touch pad _n_ shows the *n*th dashboard                                                           |
| `dashboardName`                          | last part of each path             | Names of the dashboards, same order. Shown while a dashboard is loading after a press                                  |
| `lang`, `theme`, `zoom`                  | `""`, `""`, `1`                    | Frontend settings applied to the dashboard                                                                             |
| `serverPort`                             | `8080`                             | Port of the HTTP API                                                                                                   |
| `touchPad`                               | enabled, `0x5a`, thresholds 12 / 6 | `address` and the two thresholds are for the MPR121; `keyThreshold` (default 10) is for the AT42QT2120 (at `0x1c`)     |
| `bme680`                                 | enabled, `0x77`, offset `1.3255`   | BME680 or BME688; `configFile`, `stateFile`, `bme688ConfigFile` and `bme688StateFile` are optional                     |

### Architecture

A single process (`src/main.ts`) owns everything that talks to hardware, so nothing competes for the I2C bus:

```text
                      ┌──────────────────────────── src/main.ts ───────────────────────────┐
 MPR121 ─┐            │  I2cService ── pad pressed ──► DashboardRenderer ──► EinkPanel ──► IT8951 (SPI)
 BME680 ─┴─ I2C ──────┤      │                              │  (BrowserHa: headless Chromium → Home Assistant)
                      │      └── latest reading ──► HTTP API (/api/bme680)
                      └────────────────────────────────────────────────────────────────────┘
```

| Folder         | Content                                                              |
| -------------- | -------------------------------------------------------------------- |
| `src/i2c/`     | `I2cService` (single polling loop), native backend and mock          |
| `src/sensors/` | Sensor reading model and HTTP API                                    |
| `src/display/` | Capture analysis (diff, zones, waveform) and the `DashboardRenderer` |
| `src/browser/` | Headless Chromium driving the Home Assistant frontend                |
| `src/panel/`   | IT8951 driver and panel abstraction (real or mock)                   |
| `drivers/`     | C/C++ addons, see [drivers/readme.md](drivers/readme.md)             |

### HTTP API

- `GET /api/bme680`: latest reading as JSON (`temperature`, `humidity`, `iaq`, ...). `503` when there is none yet, or when it is more than 5 minutes old.
- `GET /health`: `ok`.

### Development

```sh
deno task test    # unit and mock-mode tests (no hardware, no Chromium, no network)
deno task check   # type-check
deno task lint
```

With `"mock": true` the application runs on any PC (a mock panel and a simulated sensor).

The tests simulate every external piece (`src/testing/fakes.ts`): a fake Home Assistant returning the dashboard pages, a browser showing them, a panel that keeps what is drawn on it, and a scripted I2C bus.
They check what reaches the panel (full refresh at start, only the changed zone afterwards, GC16 when ink is erased and DU4 when it is only added), the pad presses and their merging, the recovery after a failed screenshot or a panel fault, the I2C retries (device missing, bus errors) and the sensor served by the HTTP API.

### Install eInkFrame as service

A single service runs the display, the touch pads, the sensor and the HTTP API.

```sh
nano /etc/systemd/system/einkframe.service
```

Put the following content in the file:

```properties
[Unit]
Description=einkframe
After=network.target
StartLimitIntervalSec=0

[Service]
Type=simple
Restart=always
RestartSec=1
# Keep the application (and Chromium, its child) from taking the whole board down:
# the OOM killer then hits this service, which systemd restarts, instead of freezing SSH.
MemoryHigh=330M
MemoryMax=380M
OOMPolicy=kill
# Restart the application when it freezes. NotifyAccess=all: the notification
# comes from a child of the `deno task` process.
WatchdogSec=120
NotifyAccess=all
WatchdogSignal=SIGKILL
User=root
WorkingDirectory=/root/eink-frame-ha
ExecStart=/root/.deno/bin/deno task start

[Install]
WantedBy=multi-user.target
```

Enable and start the service:

```sh
# Installing the service
systemctl daemon-reload
# Starting the service
systemctl start einkframe.service
systemctl status einkframe.service
# Enabling the service
systemctl enable einkframe.service
```

### Reboot the board when it freezes

If the whole board still hangs (SSH included), the hardware watchdog of the Raspberry reboots it. In `/etc/systemd/system.conf`:

```properties
RuntimeWatchdogSec=15
RebootWatchdogSec=2min
```

Then `systemctl daemon-reexec`. To find out why it froze, make the journal survive the reboot (`mkdir -p /var/log/journal && systemctl restart systemd-journald`, or `Storage=persistent` in `/etc/systemd/journald.conf`) and read `journalctl -b -1 -e` after the next freeze; look for `Out of memory`, `oom-kill` or `mmc0` errors.

## Only to test Waveshare display

```sh
cd
wget http://www.airspayce.com/mikem/bcm2835/bcm2835-1.75.tar.gz
tar zxvf bcm2835-1.75.tar.gz 
cd bcm2835-1.75/
./configure
make
make check
make install

cd
git clone https://github.com/nodfur/IT8951-ePaper.git
cd IT8951-ePaper/Raspberry/
make -j4
./epd -1.48 0
```
