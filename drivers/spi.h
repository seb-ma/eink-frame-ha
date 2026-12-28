#ifndef SPI_H
#define SPI_H

#include <napi.h>

// To use SPI_AUX
// #define SPI_AUX

// To add arguments checking on API calls
// #define CHECK_ARGS

#define PREAMBLE_READ 0x1000

Napi::Value writeBytes(const Napi::CallbackInfo &info);
Napi::Value writeWords(const Napi::CallbackInfo &info);
Napi::Value readWords(const Napi::CallbackInfo &info);
Napi::Value setPin(const Napi::CallbackInfo &info);
Napi::Value readPin(const Napi::CallbackInfo &info);
Napi::Value waitForValue(const Napi::CallbackInfo &info);
Napi::Value reset(const Napi::CallbackInfo &info);
Napi::Value Initialise(const Napi::CallbackInfo &info);

static Napi::Object Init(Napi::Env env, Napi::Object exports);

#endif
