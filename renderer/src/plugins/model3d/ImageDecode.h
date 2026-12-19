#pragma once
#include <cstdint>
#include <string>
#include "GltfModel.h"

namespace m3d {

// Decodes PNG/JPEG/WebP/BMP bytes with WIC into RGBA8 (straight alpha).
// Images larger than `maxDim` on either side are downscaled by powers of two.
// When `generateMips` is set the full mip chain is built on the CPU (box filter,
// averaged in linear light for sRGB images). The calling thread must have COM
// initialised.
bool DecodeImageMemory(const uint8_t* data, size_t size, uint32_t maxDim, bool srgb,
                       bool generateMips, Image& out, std::string& error);

bool DecodeImageFile(const std::wstring& path, uint32_t maxDim, bool srgb,
                     bool generateMips, Image& out, std::string& error);

} // namespace m3d
