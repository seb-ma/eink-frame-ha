#include "spi.h"

#include <unistd.h>
#include "bcm2835.h"

Napi::Value writeBytes(const Napi::CallbackInfo &info)
{
	Napi::Env env = info.Env();

#ifdef CHECK_ARGS
	if (info.Length() < 1)
	{
		Napi::TypeError::New(env, "Wrong number of arguments").ThrowAsJavaScriptException();
		return info.Env().Undefined();
	}
	if (!info[0].IsTypedArray())
	{
		Napi::TypeError::New(env, "Wrong arguments").ThrowAsJavaScriptException();
		return info.Env().Undefined();
	}
#endif

	uint8_t *data = info[0].As<Napi::Buffer<uint8_t>>().Data();
	uint32_t length = info[0].As<Napi::Buffer<uint8_t>>().Length();

#ifdef SPI_AUX
	bcm2835_aux_spi_transfern((char *)data, length);
#else
	bcm2835_spi_transfern((char *)data, length);
#endif

	return env.Undefined();
}

Napi::Value writeWords(const Napi::CallbackInfo &info)
{
	Napi::Env env = info.Env();

#ifdef CHECK_ARGS
	if (info.Length() < 1)
	{
		Napi::TypeError::New(env, "Wrong number of arguments").ThrowAsJavaScriptException();
		return info.Env().Undefined();
	}
	if (!info[0].IsBuffer())
	{
		Napi::TypeError::New(env, "Wrong arguments").ThrowAsJavaScriptException();
		return info.Env().Undefined();
	}
#endif

	uint16_t *data = info[0].As<Napi::TypedArrayOf<uint16_t>>().Data();
	uint32_t length = info[0].As<Napi::Buffer<uint16_t>>().Length();

	for (uint32_t i = 0; i < length; i++)
	{
#ifdef SPI_AUX
		bcm2835_aux_spi_transfer(data[i] >> 8);
		bcm2835_aux_spi_transfer(data[i]);
#else
		bcm2835_spi_transfer(data[i] >> 8);
		bcm2835_spi_transfer(data[i]);
#endif
	}

	return env.Undefined();
}

Napi::Value readWords(const Napi::CallbackInfo &info)
{
	Napi::Env env = info.Env();

#ifdef CHECK_ARGS
	if (info.Length() < 2)
	{
		Napi::TypeError::New(env, "Wrong number of arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
	if (!info[0].IsBuffer() || !info[1].IsNumber())
	{
		Napi::TypeError::New(env, "Wrong arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
#endif

	uint32_t length = info[1].As<Napi::Number>().Uint32Value();
	Napi::TypedArrayOf<uint16_t> words = Napi::TypedArrayOf<uint16_t>::New(env, length, napi_uint16_array);

	uint16_t wPreamble = PREAMBLE_READ;

#ifdef SPI_AUX
	bcm2835_aux_spi_transfer(wPreamble >> 8);
	bcm2835_aux_spi_transfer(wPreamble);

	// Reading the first word corresponding to the data sent
	bcm2835_aux_spi_transfer(0x00);
	bcm2835_aux_spi_transfer(0x00);

	for (uint32_t i = 0; i < length; i++)
	{
		words[i] = bcm2835_aux_spi_transfer(0x00) << 8;
		words[i] |= bcm2835_aux_spi_transfer(0x00);
	}
#else
	bcm2835_spi_transfer(wPreamble >> 8);
	bcm2835_spi_transfer(wPreamble);

	// Reading the first word corresponding to the data sent
	bcm2835_spi_transfer(0x00);
	bcm2835_spi_transfer(0x00);

	for (uint32_t i = 0; i < length; i++)
	{
		words[i] = bcm2835_spi_transfer(0x00) << 8;
		words[i] |= bcm2835_spi_transfer(0x00);
	}
#endif

	return words;
}

Napi::Value setPin(const Napi::CallbackInfo &info)
{
	Napi::Env env = info.Env();

#ifdef CHECK_ARGS
	if (info.Length() < 2)
	{
		Napi::TypeError::New(env, "Wrong number of arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
	if (!info[0].IsNumber() || !info[1].IsNumber())
	{
		Napi::TypeError::New(env, "Wrong arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
#endif

	uint8_t pin = info[0].As<Napi::Number>().Uint32Value();
	uint8_t value = info[1].As<Napi::Number>().Uint32Value();

	bcm2835_gpio_write(pin, value);

	return env.Undefined();
}

Napi::Value readPin(const Napi::CallbackInfo &info)
{
	Napi::Env env = info.Env();

#ifdef CHECK_ARGS
	if (info.Length() < 1)
	{
		Napi::TypeError::New(env, "Wrong number of arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
	if (!info[0].IsNumber())
	{
		Napi::TypeError::New(env, "Wrong arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
#endif

	uint8_t pin = info[0].As<Napi::Number>().Uint32Value();
	return Napi::Number::New(env, bcm2835_gpio_lev(pin));
}

Napi::Value waitForValue(const Napi::CallbackInfo &info)
{
	Napi::Env env = info.Env();

#ifdef CHECK_ARGS
	if (info.Length() < 2)
	{
		Napi::TypeError::New(env, "Wrong number of arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
	if (!info[0].IsNumber() || !info[1].IsNumber())
	{
		Napi::TypeError::New(env, "Wrong arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
#endif
	uint8_t pin = info[0].As<Napi::Number>().Uint32Value();
	uint8_t waitedValue = info[1].As<Napi::Number>().Uint32Value();

	uint8_t value = bcm2835_gpio_lev(pin);
	uint32_t breakCounter = 0;
	while (value != waitedValue && breakCounter++ <= 100000)
	{
		usleep(100);
		value = bcm2835_gpio_lev(pin);
	}

	if (breakCounter > 100000)
	{
		Napi::TypeError::New(env, "Waited for too long for ready signal.").ThrowAsJavaScriptException();
	}

	return env.Undefined();
}

Napi::Value Initialise(const Napi::CallbackInfo &info)
{
	Napi::Env env = info.Env();

#ifdef CHECK_ARGS
	if (info.Length() < 1)
	{
		Napi::TypeError::New(env, "Wrong number of arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
	if (!info[0].IsNumber())
	{
		Napi::TypeError::New(env, "Wrong arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
#endif

	uint8_t pin_cs = info[0].As<Napi::Number>().Uint32Value();

	if (!bcm2835_init())
	{
		printf("bcm2835 not initialised \n");
		return Napi::Boolean::New(env, false);
	}

#ifdef SPI_AUX
	bcm2835_aux_spi_begin();
	bcm2835_aux_spi_setBitOrder(BCM2835_SPI_BIT_ORDER_MSBFIRST);   // default
	bcm2835_aux_spi_setDataMode(BCM2835_SPI_MODE0);				   // default
	bcm2835_aux_spi_setClockDivider(BCM2835_SPI_CLOCK_DIVIDER_32); // default
#else
	bcm2835_spi_begin();
	bcm2835_spi_setBitOrder(BCM2835_SPI_BIT_ORDER_MSBFIRST);   // default
	bcm2835_spi_setDataMode(BCM2835_SPI_MODE0);				   // default
	// Core clock 400 MHz / 20 = 20 MHz, under the 24 MHz the IT8951 accepts.
	bcm2835_spi_setClockDivider(20);
#endif

	bcm2835_gpio_fsel(pin_cs, BCM2835_GPIO_FSEL_OUTP);
	if (info.Length() > 1 && info[1].IsNumber())
	{
		uint8_t pin_ready = info[1].As<Napi::Number>().Uint32Value();
		bcm2835_gpio_fsel(pin_ready, BCM2835_GPIO_FSEL_INPT);
	}
	if (info.Length() > 2 && info[2].IsNumber())
	{
		uint8_t pin_reset = info[2].As<Napi::Number>().Uint32Value();
		bcm2835_gpio_fsel(pin_reset, BCM2835_GPIO_FSEL_OUTP);
	}

	return Napi::Boolean::New(env, true);
}

Napi::Value reset(const Napi::CallbackInfo &info)
{
	Napi::Env env = info.Env();

#ifdef CHECK_ARGS
	if (info.Length() < 1)
	{
		Napi::TypeError::New(env, "Wrong number of arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
	if (!info[0].IsNumber())
	{
		Napi::TypeError::New(env, "Wrong arguments").ThrowAsJavaScriptException();
		return env.Null();
	}
#endif

	uint8_t pin = info[0].As<Napi::Number>().Uint32Value();

	bcm2835_gpio_write(pin, LOW);
	bcm2835_delay(100);
	bcm2835_gpio_write(pin, HIGH);

	return env.Undefined();
}

static Napi::Object Init(Napi::Env env, Napi::Object exports)
{
	exports.Set(Napi::String::New(env, "init"),
				Napi::Function::New(env, Initialise));

	exports.Set(Napi::String::New(env, "writeWords"),
				Napi::Function::New(env, writeWords));

	exports.Set(Napi::String::New(env, "writeBytes"),
				Napi::Function::New(env, writeBytes));

	exports.Set(Napi::String::New(env, "readWords"),
				Napi::Function::New(env, readWords));

	exports.Set(Napi::String::New(env, "waitForValue"),
				Napi::Function::New(env, waitForValue));

	exports.Set(Napi::String::New(env, "readPin"),
				Napi::Function::New(env, readPin));

	exports.Set(Napi::String::New(env, "setPin"),
				Napi::Function::New(env, setPin));

	exports.Set(Napi::String::New(env, "reset"),
				Napi::Function::New(env, reset));

	return exports;
}

NODE_API_MODULE(NODE_GYP_MODULE_NAME, Init)