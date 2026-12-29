/*
 * i2c_addon - Node-API glue exposing the shared I2C bus and its devices (touch
 * controller: MPR121 or AT42QT2120; sensor: BME680 or BME688) to JavaScript.
 *
 * ONE addon on purpose: the devices share the BSC1 peripheral, so they must
 * be driven by one owner (see i2c/i2c_bus.h). Everything here is synchronous and
 * must be called from the thread that called open(); the TypeScript side
 * (src/i2c/i2cService.ts) schedules the calls.
 *
 * Errors: functions throw a JavaScript Error with the reason, except where the
 * result is a plain status (mpr121Begin, mpr121Touched...).
 */
#include <napi.h>

#include <string>

extern "C"
{
#include "at42qt2120.h"
#include "bme680_bsec.h"
#include "i2c_bus.h"
#include "mpr121.h"
}

namespace
{
constexpr size_t kErrorLength = 256;

/* Throw `message` as a JavaScript Error and return undefined. */
Napi::Value Throw(const Napi::Env &env, const char *message)
{
  Napi::Error::New(env, message).ThrowAsJavaScriptException();
  return env.Undefined();
}

/* Read a required numeric argument; throws and returns false when missing. */
bool ReadNumber(const Napi::CallbackInfo &info, size_t index, double *value)
{
  if (info.Length() <= index || !info[index].IsNumber())
  {
    Throw(info.Env(), "invalid arguments");
    return false;
  }
  *value = info[index].As<Napi::Number>().DoubleValue();
  return true;
}

/* ------------------------------------------------------------------- */
/* Bus                                                                  */
/* ------------------------------------------------------------------- */

/* open(): map the peripherals and activate the bus. */
Napi::Value Open(const Napi::CallbackInfo &info)
{
  char err[kErrorLength] = "";

  if (i2c_bus_open(err, sizeof(err)) != 0)
    return Throw(info.Env(), err);
  return info.Env().Undefined();
}

/* close(): release the bus. The sensor is not saved: call bme680End() first. */
Napi::Value Close(const Napi::CallbackInfo &info)
{
  i2c_bus_close();
  return info.Env().Undefined();
}

/* ------------------------------------------------------------------- */
/* MPR121                                                               */
/* ------------------------------------------------------------------- */

/* mpr121Begin(address, touchThreshold, releaseThreshold, autoconfig): boolean */
Napi::Value Mpr121Begin(const Napi::CallbackInfo &info)
{
  double address, touch, release;

  if (!ReadNumber(info, 0, &address) || !ReadNumber(info, 1, &touch) || !ReadNumber(info, 2, &release))
    return info.Env().Undefined();
  const bool autoconfig = info.Length() > 3 && info[3].ToBoolean().Value();

  const int status = mpr121_begin(static_cast<uint8_t>(address), static_cast<uint8_t>(touch),
                                  static_cast<uint8_t>(release), autoconfig ? 1 : 0);
  return Napi::Boolean::New(info.Env(), status == 0);
}

/* mpr121Touched(): 12-bit mask of the touched pads, -1 on bus error. */
Napi::Value Mpr121Touched(const Napi::CallbackInfo &info)
{
  return Napi::Number::New(info.Env(), mpr121_touched());
}

/* mpr121FilteredData(channel): 10-bit filtered capacitance, -1 on error. */
Napi::Value Mpr121FilteredData(const Napi::CallbackInfo &info)
{
  double channel;
  if (!ReadNumber(info, 0, &channel))
    return info.Env().Undefined();
  return Napi::Number::New(info.Env(), mpr121_filtered_data(static_cast<uint8_t>(channel)));
}

/* mpr121BaselineData(channel): baseline (10-bit scale), -1 on error. */
Napi::Value Mpr121BaselineData(const Napi::CallbackInfo &info)
{
  double channel;
  if (!ReadNumber(info, 0, &channel))
    return info.Env().Undefined();
  return Napi::Number::New(info.Env(), mpr121_baseline_data(static_cast<uint8_t>(channel)));
}

/* mpr121SetThresholds(touch, release): boolean */
Napi::Value Mpr121SetThresholds(const Napi::CallbackInfo &info)
{
  double touch, release;
  if (!ReadNumber(info, 0, &touch) || !ReadNumber(info, 1, &release))
    return info.Env().Undefined();
  return Napi::Boolean::New(
      info.Env(), mpr121_set_thresholds(static_cast<uint8_t>(touch), static_cast<uint8_t>(release)) == 0);
}

/* ------------------------------------------------------------------- */
/* AT42QT2120                                                           */
/* ------------------------------------------------------------------- */

/* at42Begin(threshold): boolean */
Napi::Value At42Begin(const Napi::CallbackInfo &info)
{
  double threshold;
  if (!ReadNumber(info, 0, &threshold))
    return info.Env().Undefined();
  return Napi::Boolean::New(info.Env(), at42qt2120_begin(static_cast<uint8_t>(threshold)) == 0);
}

/* at42Touched(): 12-bit mask of the touched channels, -1 on bus error. */
Napi::Value At42Touched(const Napi::CallbackInfo &info)
{
  return Napi::Number::New(info.Env(), at42qt2120_touched());
}

/* ------------------------------------------------------------------- */
/* BME680                                                               */
/* ------------------------------------------------------------------- */

/*
 * bme680Begin({ address, temperatureOffset, configFile?, stateFile? }): void
 * Throws when the sensor or BSEC cannot be initialized.
 */
Napi::Value Bme680Begin(const Napi::CallbackInfo &info)
{
  const Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsObject())
    return Throw(env, "invalid arguments");
  const Napi::Object options = info[0].As<Napi::Object>();

  std::string configFile;
  std::string stateFile;
  std::string configFile688;
  std::string stateFile688;
  bme680_options_t native = {};

  native.i2c_address = static_cast<uint8_t>(options.Get("address").ToNumber().Uint32Value());
  native.temp_offset = options.Get("temperatureOffset").ToNumber().FloatValue();

  if (options.Get("configFile").IsString())
  {
    configFile = options.Get("configFile").As<Napi::String>().Utf8Value();
    native.config_file = configFile.c_str();
  }
  if (options.Get("stateFile").IsString())
  {
    stateFile = options.Get("stateFile").As<Napi::String>().Utf8Value();
    native.state_file = stateFile.c_str();
  }
  if (options.Get("configFile688").IsString())
  {
    configFile688 = options.Get("configFile688").As<Napi::String>().Utf8Value();
    native.config_file_688 = configFile688.c_str();
  }
  if (options.Get("stateFile688").IsString())
  {
    stateFile688 = options.Get("stateFile688").As<Napi::String>().Utf8Value();
    native.state_file_688 = stateFile688.c_str();
  }

  char err[kErrorLength] = "";
  if (bme680_open(&native, err, sizeof(err)) != 0)
    return Throw(env, err);
  return env.Undefined();
}

/*
 * bme680Step(): the new reading, or null when there is nothing new yet.
 * Cheap: call it every ~100 ms. Throws on a fatal sensor error, after which
 * bme680End() must be called before any new bme680Begin().
 */
Napi::Value Bme680Step(const Napi::CallbackInfo &info)
{
  const Napi::Env env = info.Env();
  bme680_sample_t sample;
  char err[kErrorLength] = "";

  const int status = bme680_step(&sample, err, sizeof(err));
  if (status < 0)
    return Throw(env, err);
  if (status == 0)
    return env.Null();

  Napi::Object reading = Napi::Object::New(env);
  reading.Set("timestampNs", Napi::Number::New(env, static_cast<double>(sample.timestamp_ns)));
  reading.Set("iaq", Napi::Number::New(env, sample.iaq));
  reading.Set("iaqAccuracy", Napi::Number::New(env, sample.iaq_accuracy));
  reading.Set("temperature", Napi::Number::New(env, sample.temperature));
  reading.Set("humidity", Napi::Number::New(env, sample.humidity));
  reading.Set("staticIaq", Napi::Number::New(env, sample.static_iaq));
  reading.Set("co2Equivalent", Napi::Number::New(env, sample.co2_equivalent));
  reading.Set("breathVocEquivalent", Napi::Number::New(env, sample.breath_voc_equivalent));
  reading.Set("gasPercentage", Napi::Number::New(env, sample.gas_percentage));
  reading.Set("compensatedGas", Napi::Number::New(env, sample.compensated_gas));
  reading.Set("rawPressure", Napi::Number::New(env, sample.raw_pressure));
  reading.Set("rawTemperature", Napi::Number::New(env, sample.raw_temperature));
  reading.Set("rawHumidity", Napi::Number::New(env, sample.raw_humidity));
  reading.Set("rawGas", Napi::Number::New(env, sample.raw_gas));
  reading.Set("rawGasIndex", Napi::Number::New(env, sample.raw_gas_index));
  reading.Set("stabStatus", Napi::Number::New(env, sample.stab_status));
  reading.Set("runInStatus", Napi::Number::New(env, sample.run_in_status));
  reading.Set("bsecStatus", Napi::Number::New(env, sample.bsec_status));
  return reading;
}

/* bme680End(): save the BSEC state and release the sensor. Safe when closed. */
Napi::Value Bme680End(const Napi::CallbackInfo &info)
{
  bme680_close();
  return info.Env().Undefined();
}

Napi::Object Init(Napi::Env env, Napi::Object exports)
{
  exports.Set("open", Napi::Function::New(env, Open));
  exports.Set("close", Napi::Function::New(env, Close));

  exports.Set("mpr121Begin", Napi::Function::New(env, Mpr121Begin));
  exports.Set("mpr121Touched", Napi::Function::New(env, Mpr121Touched));
  exports.Set("mpr121FilteredData", Napi::Function::New(env, Mpr121FilteredData));
  exports.Set("mpr121BaselineData", Napi::Function::New(env, Mpr121BaselineData));
  exports.Set("mpr121SetThresholds", Napi::Function::New(env, Mpr121SetThresholds));

  exports.Set("at42Begin", Napi::Function::New(env, At42Begin));
  exports.Set("at42Touched", Napi::Function::New(env, At42Touched));

  exports.Set("bme680Begin", Napi::Function::New(env, Bme680Begin));
  exports.Set("bme680Step", Napi::Function::New(env, Bme680Step));
  exports.Set("bme680End", Napi::Function::New(env, Bme680End));
  return exports;
}
} // namespace

NODE_API_MODULE(NODE_GYP_MODULE_NAME, Init)
