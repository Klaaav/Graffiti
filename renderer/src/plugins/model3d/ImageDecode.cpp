#define NOMINMAX
#include "ImageDecode.h"

#include <windows.h>
#include <wincodec.h>
#include <wrl/client.h>
#include <algorithm>
#include <cmath>
#include <limits>

#pragma comment(lib, "windowscodecs.lib")

using Microsoft::WRL::ComPtr;

namespace m3d {
namespace {

constexpr uint32_t kAbsoluteMaxDim = 16384;
constexpr uint64_t kMaxEncodedBytes = 256ull * 1024 * 1024;

struct SrgbTables {
    float toLinear[256];
    SrgbTables() {
        for (int i = 0; i < 256; ++i) {
            float c = i / 255.0f;
            toLinear[i] = c <= 0.04045f ? c / 12.92f : std::pow((c + 0.055f) / 1.055f, 2.4f);
        }
    }
};

const SrgbTables& Tables() {
    static const SrgbTables t;   // thread-safe static init (C++11)
    return t;
}

uint8_t LinearToSrgbByte(float v) {
    v = std::clamp(v, 0.0f, 1.0f);
    float s = v <= 0.0031308f ? v * 12.92f : 1.055f * std::pow(v, 1.0f / 2.4f) - 0.055f;
    return static_cast<uint8_t>(std::lround(std::clamp(s, 0.0f, 1.0f) * 255.0f));
}

void BuildMips(Image& img) {
    const auto& t = Tables();
    img.mipOffsets.clear();
    img.mipOffsets.push_back(0);

    // Compute total size first so pixels is allocated once.
    uint32_t w = img.width, h = img.height;
    size_t total = size_t(w) * h * 4;
    uint32_t levels = 1;
    while (w > 1 || h > 1) {
        w = std::max(1u, w / 2);
        h = std::max(1u, h / 2);
        total += size_t(w) * h * 4;
        ++levels;
    }
    img.pixels.resize(total);

    w = img.width;
    h = img.height;
    size_t srcOffset = 0;
    size_t dstOffset = size_t(w) * h * 4;
    for (uint32_t level = 1; level < levels; ++level) {
        const uint32_t nw = std::max(1u, w / 2);
        const uint32_t nh = std::max(1u, h / 2);
        const uint8_t* src = img.pixels.data() + srcOffset;
        uint8_t* dst = img.pixels.data() + dstOffset;
        for (uint32_t y = 0; y < nh; ++y) {
            const uint32_t y0 = std::min(h - 1, y * 2);
            const uint32_t y1 = std::min(h - 1, y * 2 + 1);
            for (uint32_t x = 0; x < nw; ++x) {
                const uint32_t x0 = std::min(w - 1, x * 2);
                const uint32_t x1 = std::min(w - 1, x * 2 + 1);
                const uint8_t* p[4] = {
                    src + (size_t(y0) * w + x0) * 4, src + (size_t(y0) * w + x1) * 4,
                    src + (size_t(y1) * w + x0) * 4, src + (size_t(y1) * w + x1) * 4 };
                uint8_t* o = dst + (size_t(y) * nw + x) * 4;
                for (int c = 0; c < 3; ++c) {
                    if (img.srgb) {
                        float s = t.toLinear[p[0][c]] + t.toLinear[p[1][c]] + t.toLinear[p[2][c]] + t.toLinear[p[3][c]];
                        o[c] = LinearToSrgbByte(s * 0.25f);
                    } else {
                        o[c] = static_cast<uint8_t>((p[0][c] + p[1][c] + p[2][c] + p[3][c] + 2) / 4);
                    }
                }
                o[3] = static_cast<uint8_t>((p[0][3] + p[1][3] + p[2][3] + p[3][3] + 2) / 4);
            }
        }
        img.mipOffsets.push_back(dstOffset);
        srcOffset = dstOffset;
        dstOffset += size_t(nw) * nh * 4;
        w = nw;
        h = nh;
    }
    img.mipCount = levels;
}

bool DecodeFromDecoder(IWICImagingFactory* factory, IWICBitmapDecoder* decoder, uint32_t maxDim,
                       bool srgb, bool generateMips, Image& out, std::string& error) {
    ComPtr<IWICBitmapFrameDecode> frame;
    if (FAILED(decoder->GetFrame(0, &frame))) { error = "image has no frames"; return false; }

    UINT w = 0, h = 0;
    if (FAILED(frame->GetSize(&w, &h)) || w == 0 || h == 0) { error = "invalid image size"; return false; }
    if (w > kAbsoluteMaxDim || h > kAbsoluteMaxDim) { error = "image larger than 16384px"; return false; }

    UINT tw = w, th = h;
    const uint32_t cap = std::clamp(maxDim, 1u, kAbsoluteMaxDim);
    while (tw > cap || th > cap) {
        tw = std::max(1u, tw / 2);
        th = std::max(1u, th / 2);
    }

    ComPtr<IWICBitmapSource> source = frame;
    if (tw != w || th != h) {
        ComPtr<IWICBitmapScaler> scaler;
        if (FAILED(factory->CreateBitmapScaler(&scaler)) ||
            FAILED(scaler->Initialize(frame.Get(), tw, th, WICBitmapInterpolationModeFant))) {
            error = "image scaling failed";
            return false;
        }
        source = scaler;
    }

    ComPtr<IWICFormatConverter> converter;
    if (FAILED(factory->CreateFormatConverter(&converter)) ||
        FAILED(converter->Initialize(source.Get(), GUID_WICPixelFormat32bppRGBA,
                                     WICBitmapDitherTypeNone, nullptr, 0.0,
                                     WICBitmapPaletteTypeCustom))) {
        error = "unsupported pixel format";
        return false;
    }

    const size_t stride = size_t(tw) * 4;
    const size_t base = stride * th;
    if (base > std::numeric_limits<UINT>::max()) { error = "image too large"; return false; }

    out = Image{};
    out.width = tw;
    out.height = th;
    out.srgb = srgb;
    out.pixels.resize(base);
    if (FAILED(converter->CopyPixels(nullptr, static_cast<UINT>(stride), static_cast<UINT>(base), out.pixels.data()))) {
        error = "image decode failed";
        out = Image{};
        return false;
    }

    if (generateMips) {
        BuildMips(out);
    } else {
        out.mipCount = 1;
        out.mipOffsets = { 0 };
    }
    return true;
}

} // namespace

bool DecodeImageMemory(const uint8_t* data, size_t size, uint32_t maxDim, bool srgb,
                       bool generateMips, Image& out, std::string& error) {
    if (!data || size == 0 || size > kMaxEncodedBytes || size > std::numeric_limits<DWORD>::max()) {
        error = "invalid image data";
        return false;
    }
    ComPtr<IWICImagingFactory> factory;
    if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                IID_PPV_ARGS(&factory)))) {
        error = "WIC unavailable";
        return false;
    }
    ComPtr<IWICStream> stream;
    if (FAILED(factory->CreateStream(&stream)) ||
        FAILED(stream->InitializeFromMemory(const_cast<BYTE*>(data), static_cast<DWORD>(size)))) {
        error = "image stream failed";
        return false;
    }
    ComPtr<IWICBitmapDecoder> decoder;
    if (FAILED(factory->CreateDecoderFromStream(stream.Get(), nullptr,
                                                WICDecodeMetadataCacheOnDemand, &decoder))) {
        error = "unsupported image format";
        return false;
    }
    return DecodeFromDecoder(factory.Get(), decoder.Get(), maxDim, srgb, generateMips, out, error);
}

bool DecodeImageFile(const std::wstring& path, uint32_t maxDim, bool srgb, bool generateMips,
                     Image& out, std::string& error) {
    ComPtr<IWICImagingFactory> factory;
    if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                IID_PPV_ARGS(&factory)))) {
        error = "WIC unavailable";
        return false;
    }
    ComPtr<IWICBitmapDecoder> decoder;
    if (FAILED(factory->CreateDecoderFromFilename(path.c_str(), nullptr, GENERIC_READ,
                                                  WICDecodeMetadataCacheOnDemand, &decoder))) {
        error = "could not open background image";
        return false;
    }
    return DecodeFromDecoder(factory.Get(), decoder.Get(), maxDim, srgb, generateMips, out, error);
}

} // namespace m3d
