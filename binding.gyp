{
  # Native addons of the application, built with node-gyp (`deno task build`).
  #
  #   spi.node  SPI transport of the IT8951 e-ink controller
  #   i2c.node  the I2C bus and its two devices: MPR121 touch pads + BME680/BSEC
  #             sensor, or AT42QT2120 + BME688 on the board of hardware/. One
  #             addon on purpose: the devices share the same peripheral and
  #             must be driven by one owner (see drivers/i2c/).
  #
  # BSEC (Bosch, proprietary, not redistributable) must be unpacked in
  # third-party/. The package, library variant and sensor configuration can be
  # changed through environment variables, e.g. to build on a PC:
  #
  #   BSEC_ARCH=gcc/Linux/m64 deno task build
  #
  # Other architectures: <BSEC_DIR>/algo/bsec_IAQ/bin/. Other configurations
  # (sampling period, supply voltage, calibration length):
  # <BSEC_DIR>/algo/bsec_IAQ/config/bme680/ (BSEC_CONFIG) and .../bme688/
  # (BSEC_CONFIG_688). Both are copied, the sensor found at run time picks one.
  "variables": {
    "bsec_dir": "<!(node -p \"process.env.BSEC_DIR || 'third-party/bsec2-6-1-0_generic_release_22102024'\")",
    "bsec_arch": "<!(node -p \"process.env.BSEC_ARCH || 'RaspberryPi/PiFour_Armv8'\")",
    "bsec_config": "<!(node -p \"process.env.BSEC_CONFIG || 'bme680_iaq_33v_3s_4d'\")",
    "bsec_config_688": "<!(node -p \"process.env.BSEC_CONFIG_688 || 'bme688_iaq_33v_3s_4d'\")",
  },
  "targets": [
    {
      "target_name": "spi",
      "cflags!": ["-fno-exceptions"],
      "cflags_cc!": ["-fno-exceptions"],
      "sources": ["drivers/spi.cc", "drivers/bcm2835.c"],
      "include_dirs": ["<!@(node -p \"require('node-addon-api').include\")"],
      "dependencies": ["<!(node -p \"require('node-addon-api').gyp\")"],
      "defines": ["NAPI_DISABLE_CPP_EXCEPTIONS"],
    },
    {
      "target_name": "i2c",
      "cflags!": ["-fno-exceptions"],
      "cflags_cc!": ["-fno-exceptions"],
      # Bosch's bme68x driver relies on tentative definitions in headers.
      "cflags_c": ["-fcommon"],
      "sources": [
        "drivers/i2c/i2c_addon.cc",
        "drivers/i2c/i2c_bus.c",
        "drivers/i2c/mpr121.c",
        "drivers/i2c/at42qt2120.c",
        "drivers/i2c/bme680_bsec.c",
        "drivers/bcm2835.c",
        "<(bsec_dir)/examples/BSEC_Integration_Examples/src/bme68x/bme68x.c",
      ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")",
        "drivers",
        "drivers/i2c",
        "<(bsec_dir)/examples/BSEC_Integration_Examples/src/bme68x",
        "<(bsec_dir)/examples/BSEC_Integration_Examples/src/inc",
      ],
      "dependencies": ["<!(node -p \"require('node-addon-api').gyp\")"],
      "defines": ["NAPI_DISABLE_CPP_EXCEPTIONS"],
      # BSEC algorithm library, linked statically (it is built position independent).
      "libraries": ["<(module_root_dir)/<(bsec_dir)/algo/bsec_IAQ/bin/<(bsec_arch)/libalgobsec.a", "-lm"],
      # BSEC sensor configurations, loaded at runtime from build/Release/bsec_iaq.config
      # (BME680) and build/Release/bme688/bsec_iaq.config (BME688).
      "copies": [
        {
          "destination": "<(PRODUCT_DIR)",
          "files": ["<(module_root_dir)/<(bsec_dir)/algo/bsec_IAQ/config/bme680/<(bsec_config)/bsec_iaq.config"],
        },
        {
          "destination": "<(PRODUCT_DIR)/bme688",
          "files": ["<(module_root_dir)/<(bsec_dir)/algo/bsec_IAQ/config/bme688/<(bsec_config_688)/bsec_iaq.config"],
        },
      ],
    },
  ],
}
