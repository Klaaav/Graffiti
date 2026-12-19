#define NOMINMAX
#include "SceneConfig.h"

#include <windows.h>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <fstream>
#include <sstream>
#include <vector>

#include "../../ipc/json.hpp"

using json = nlohmann::json;

namespace m3d {
namespace {

// 0 means "follow the display"; anything else is a whole number of frames
// per second in [15, 240].
float ClampFps(float v) {
    if (!std::isfinite(v) || v < 1.0f) return 0.0f;
    return std::round(std::min(std::max(v, 15.0f), 240.0f));
}

float Clampf(float v, float lo, float hi, float fallback) {
    if (!std::isfinite(v)) return fallback;
    return std::clamp(v, lo, hi);
}

float Num(const json& obj, const char* key, float lo, float hi, float fallback) {
    if (!obj.is_object()) return fallback;
    auto it = obj.find(key);
    if (it == obj.end() || !it->is_number()) return fallback;
    return Clampf(it->get<float>(), lo, hi, fallback);
}

bool Bool(const json& obj, const char* key, bool fallback) {
    if (!obj.is_object()) return fallback;
    auto it = obj.find(key);
    if (it == obj.end() || !it->is_boolean()) return fallback;
    return it->get<bool>();
}

bool ParseHexColor(const std::string& s, float out[3]) {
    if (s.size() != 7 || s[0] != '#') return false;
    for (size_t i = 1; i < 7; ++i) if (!std::isxdigit(static_cast<unsigned char>(s[i]))) return false;
    for (int c = 0; c < 3; ++c) out[c] = std::stoi(s.substr(1 + c * 2, 2), nullptr, 16) / 255.0f;
    return true;
}

std::wstring FullPath(const std::wstring& p) {
    DWORD n = GetFullPathNameW(p.c_str(), 0, nullptr, nullptr);
    if (n == 0 || n > 32768) return L"";
    std::wstring out(n, L'\0');
    DWORD m = GetFullPathNameW(p.c_str(), n, out.data(), nullptr);
    if (m == 0 || m >= n) return L"";
    out.resize(m);
    return out;
}

bool HasExtension(const std::wstring& path, std::initializer_list<const wchar_t*> exts) {
    size_t dot = path.find_last_of(L'.');
    if (dot == std::wstring::npos) return false;
    std::wstring e = path.substr(dot);
    for (const wchar_t* x : exts)
        if (CompareStringOrdinal(e.c_str(), -1, x, -1, TRUE) == CSTR_EQUAL) return true;
    return false;
}

// Resolves `p` and requires it to live strictly inside `root` (which ends in '\').
bool ResolveInside(const std::string& utf8, const std::wstring& root, std::wstring& out) {
    if (utf8.empty() || utf8.size() > 4096) return false;
    std::wstring w = Utf8ToWide(utf8);
    if (w.empty() || w.find(L'\0') != std::wstring::npos) return false;
    std::wstring full = FullPath(w);
    if (full.size() <= root.size()) return false;
    if (CompareStringOrdinal(full.c_str(), static_cast<int>(root.size()), root.c_str(),
                             static_cast<int>(root.size()), TRUE) != CSTR_EQUAL) return false;
    // Reject alternate data streams and device paths after the root.
    if (full.find(L':', root.size()) != std::wstring::npos) return false;
    out = full;
    return true;
}

} // namespace

std::wstring Utf8ToWide(const std::string& s) {
    if (s.empty()) return L"";
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (n <= 0) return L"";
    std::wstring w(static_cast<size_t>(n), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), static_cast<int>(s.size()), w.data(), n);
    return w;
}

static bool LoadSceneConfigImpl(const std::wstring& scenePath, SceneConfig& out, std::string& error) {
    out = SceneConfig{};
    const std::wstring full = FullPath(scenePath);
    const size_t slash = full.find_last_of(L"\\/");
    if (full.empty() || slash == std::wstring::npos) { error = "invalid scene path"; return false; }
    const std::wstring root = full.substr(0, slash + 1);

    std::ifstream file(full, std::ios::binary);
    if (!file) { error = "scene file could not be opened"; return false; }
    file.seekg(0, std::ios::end);
    const std::streamoff size = file.tellg();
    if (size <= 0 || size > 1024 * 1024) { error = "scene file has an invalid size"; return false; }
    file.seekg(0, std::ios::beg);
    std::string text(static_cast<size_t>(size), '\0');
    file.read(text.data(), size);

    json j = json::parse(text, nullptr, false);
    if (j.is_discarded() || !j.is_object()) { error = "scene file is not valid JSON"; return false; }

    const std::string model = j.value("model", std::string());
    if (!ResolveInside(model, root, out.modelPath) || !HasExtension(out.modelPath, { L".glb" })) {
        error = "scene model path is missing or outside the Graffiti folder";
        return false;
    }

    const json bg = j.value("background", json::object());
    if (bg.is_object()) {
        const std::string type = bg.value("type", std::string("color"));
        const std::string color = bg.value("color", std::string());
        ParseHexColor(color, out.bgColor);
        if (type == "image") {
            const std::string img = bg.value("image", std::string());
            if (ResolveInside(img, root, out.bgImagePath) &&
                HasExtension(out.bgImagePath, { L".png", L".jpg", L".jpeg", L".webp", L".bmp" })) {
                out.bgIsImage = true;
            }
        }
    }

    const json t = j.value("transform", json::object());
    out.posX = Num(t, "x", -1.5f, 1.5f, out.posX);
    out.posY = Num(t, "y", -1.5f, 1.5f, out.posY);
    out.scale = Num(t, "scale", 0.05f, 3.0f, out.scale);
    out.rotX = Num(t, "rotX", -180.0f, 180.0f, out.rotX);
    out.rotY = Num(t, "rotY", -180.0f, 180.0f, out.rotY);
    out.rotZ = Num(t, "rotZ", -180.0f, 180.0f, out.rotZ);

    const json in = j.value("interaction", json::object());
    out.yawRange = Num(in, "yawRange", 0.0f, 90.0f, out.yawRange);
    out.pitchRange = Num(in, "pitchRange", 0.0f, 60.0f, out.pitchRange);
    out.smoothing = Num(in, "smoothing", 0.0f, 1.0f, out.smoothing);
    out.invert = Bool(in, "invert", out.invert);

    const json l = j.value("lighting", json::object());
    out.exposure = Num(l, "exposure", 0.1f, 4.0f, out.exposure);
    out.environment = Num(l, "environment", 0.0f, 4.0f, out.environment);
    out.keyLight = Num(l, "keyLight", 0.0f, 8.0f, out.keyLight);

    const json pf = j.value("performance", json::object());
    out.fps = ClampFps(Num(pf, "fps", 0.0f, 240.0f, out.fps));
    out.renderScale = Num(pf, "resolution", 0.5f, 1.0f, out.renderScale);
    return true;
}

bool LoadSceneConfig(const std::wstring& scenePath, SceneConfig& out, std::string& error) {
    // json::value() throws on type mismatches; a malformed file must never
    // take the renderer down.
    try {
        return LoadSceneConfigImpl(scenePath, out, error);
    } catch (const std::exception&) {
        out = SceneConfig{};
        error = "scene file has invalid field types";
        return false;
    }
}

bool ApplySceneSetting(SceneConfig& c, const char* key, float v) {
    if (!key || std::strncmp(key, "model3d.", 8) != 0) return false;
    const char* k = key + 8;
    struct Field { const char* name; float* dst; float lo, hi; };
    const Field fields[] = {
        { "x", &c.posX, -1.5f, 1.5f },          { "y", &c.posY, -1.5f, 1.5f },
        { "scale", &c.scale, 0.05f, 3.0f },
        { "rotX", &c.rotX, -180.0f, 180.0f },   { "rotY", &c.rotY, -180.0f, 180.0f },
        { "rotZ", &c.rotZ, -180.0f, 180.0f },
        { "yawRange", &c.yawRange, 0.0f, 90.0f }, { "pitchRange", &c.pitchRange, 0.0f, 60.0f },
        { "smoothing", &c.smoothing, 0.0f, 1.0f },
        { "exposure", &c.exposure, 0.1f, 4.0f }, { "environment", &c.environment, 0.0f, 4.0f },
        { "keyLight", &c.keyLight, 0.0f, 8.0f },
        { "resolution", &c.renderScale, 0.5f, 1.0f },
    };
    for (const Field& f : fields) {
        if (std::strcmp(k, f.name) == 0) {
            *f.dst = Clampf(v, f.lo, f.hi, *f.dst);
            return true;
        }
    }
    if (std::strcmp(k, "fps") == 0) {
        if (std::isfinite(v)) c.fps = ClampFps(v);
        return true;
    }
    if (std::strcmp(k, "invert") == 0) {
        if (std::isfinite(v)) c.invert = v > 0.5f;
        return true;
    }
    return false;
}

} // namespace m3d
