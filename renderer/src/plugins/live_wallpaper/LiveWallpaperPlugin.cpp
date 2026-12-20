// LiveWallpaper plugin: plays a trimmed section of a video file behind the
// desktop icons, looping seamlessly.
//
// Scene file (written by the Graffiti app, %APPDATA%\Graffiti\live\scene.json):
//   { "version": 1, "video": "<file inside the scene folder>",
//     "start": seconds, "end": seconds (0 = end of file), "fit": "fill" | "fit" }
//
// Design
// - Media Foundation decodes on the renderer's own D3D11 device (hardware
//   decode when available; a second device would cost another driver memory
//   pool). The device is made multithread-protected for that.
// - Frames stay in the decoder's own format (NV12, or P010 for 10-bit video)
//   and the pixel shader converts them to RGB: no video processor and no
//   extra RGB surface pool. Exactly two decoders exist (see the loop below).
// - A decode thread keeps up to kMaxQueued frames ready. The render thread
//   shows each frame when the playback clock reaches it and copies it into a
//   texture it owns, so the decoder's surfaces are released right away.
// - The playback clock only runs while the core is drawing: when the desktop
//   is hidden it stops, and playback resumes where it was (no fast-forward).
// - Seamless loop: shortly before the trim end a second reader seeks to the
//   trim start and decodes its first frame; at the end the two swap, and the
//   finished reader becomes the next loop's spare.
// - Draws only when a new frame is due (GraffitiPlugin_WantsFrame).

#include <windows.h>
#include <d3d11.h>
#include <d3d10.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mferror.h>
#include <wrl/client.h>

#include <algorithm>
#include <atomic>
#include <climits>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <deque>
#include <fstream>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "../interface/PluginAPI.h"
#include "../../ipc/json.hpp"

using Microsoft::WRL::ComPtr;
using json = nlohmann::json;

namespace {

constexpr size_t kMaxQueued = 2;            // decoded frames held ahead of the clock
constexpr double kSpareLeadSeconds = 3.0;   // prepare the loop reader this early
constexpr double kMinClipSeconds = 0.2;
constexpr double kPauseGapSeconds = 0.25;   // longer gaps between draws = paused
constexpr double kResyncLateSeconds = 0.5;  // later than this: re-base the clock
constexpr LONGLONG kHns = 10000000;         // 100 ns units per second
constexpr double kSlowSeekSeconds = 0.15;   // a loop seek slower than this is visible
constexpr UINT64 kSparePixelLimit = 2560ull * 1440ull;   // largest video given a second decoder

// ---- Small helpers ----

std::wstring PluginDirectory() {
    HMODULE self = nullptr;
    GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                       reinterpret_cast<LPCWSTR>(&PluginDirectory), &self);
    wchar_t buf[MAX_PATH * 2] = {};
    DWORD n = GetModuleFileNameW(self, buf, static_cast<DWORD>(std::size(buf)));
    std::wstring path(buf, n);
    size_t slash = path.find_last_of(L"\\/");
    return slash == std::wstring::npos ? L"." : path.substr(0, slash);
}

bool ReadBlob(const std::wstring& path, std::vector<char>& out, std::streamoff maxBytes) {
    std::ifstream f(path, std::ios::binary | std::ios::ate);
    if (!f) return false;
    std::streamoff size = f.tellg();
    if (size <= 0 || size > maxBytes) return false;
    out.resize(static_cast<size_t>(size));
    f.seekg(0);
    f.read(out.data(), size);
    return static_cast<bool>(f);
}

std::wstring Utf8ToWide(const std::string& s) {
    if (s.empty()) return L"";
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (n <= 0) return L"";
    std::wstring w(static_cast<size_t>(n), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), static_cast<int>(s.size()), w.data(), n);
    return w;
}

std::wstring FullPath(const std::wstring& p) {
    wchar_t buf[MAX_PATH * 4] = {};
    DWORD n = GetFullPathNameW(p.c_str(), static_cast<DWORD>(std::size(buf)), buf, nullptr);
    if (n == 0 || n >= std::size(buf)) return L"";
    return std::wstring(buf, n);
}

bool HasExtension(const std::wstring& path, std::initializer_list<const wchar_t*> exts) {
    size_t dot = path.find_last_of(L'.');
    if (dot == std::wstring::npos) return false;
    std::wstring e = path.substr(dot);
    for (const wchar_t* x : exts)
        if (CompareStringOrdinal(e.c_str(), -1, x, -1, TRUE) == CSTR_EQUAL) return true;
    return false;
}

// Resolves `utf8` and requires it to live strictly inside `root` (ends in '\').
bool ResolveInside(const std::string& utf8, const std::wstring& root, std::wstring& out) {
    if (utf8.empty() || utf8.size() > 4096) return false;
    std::wstring w = Utf8ToWide(utf8);
    if (w.empty() || w.find(L'\0') != std::wstring::npos) return false;
    std::wstring full = FullPath(w);
    if (full.size() <= root.size()) return false;
    if (CompareStringOrdinal(full.c_str(), static_cast<int>(root.size()), root.c_str(),
                             static_cast<int>(root.size()), TRUE) != CSTR_EQUAL) return false;
    if (full.find(L':', root.size()) != std::wstring::npos) return false;   // no streams/devices
    out = full;
    return true;
}

bool EndsWithJson(const char* p) {
    if (!p) return false;
    size_t n = strlen(p);
    return n > 5 && _stricmp(p + n - 5, ".json") == 0;
}

double Finite(double v, double lo, double hi, double fallback) {
    return std::isfinite(v) ? std::clamp(v, lo, hi) : fallback;
}

std::string HrText(const char* what, HRESULT hr) {
    char buf[96];
    snprintf(buf, sizeof buf, "%s (0x%08lX)", what, static_cast<unsigned long>(hr));
    return buf;
}

// ---- Scene ----

struct LiveConfig {
    std::wstring videoPath;
    double start = 0.0;   // seconds
    double end = 0.0;     // seconds, 0 = end of file
    bool fit = false;     // false = fill (crop), true = fit (letterbox)

    bool SameClip(const LiveConfig& o) const {
        return videoPath == o.videoPath && start == o.start && end == o.end;
    }
};

bool LoadScene(const std::wstring& scenePath, LiveConfig& out, std::string& error) {
    out = LiveConfig{};
    const std::wstring full = FullPath(scenePath);
    const size_t slash = full.find_last_of(L"\\/");
    if (full.empty() || slash == std::wstring::npos) { error = "invalid scene path"; return false; }
    const std::wstring root = full.substr(0, slash + 1);

    std::vector<char> bytes;
    if (!ReadBlob(full, bytes, 64 * 1024)) { error = "scene file could not be read"; return false; }
    json j = json::parse(bytes.begin(), bytes.end(), nullptr, false);
    if (j.is_discarded() || !j.is_object()) { error = "scene file is not valid JSON"; return false; }

    try {
        const std::string video = j.value("video", std::string());
        if (!ResolveInside(video, root, out.videoPath) ||
            !HasExtension(out.videoPath, { L".mp4", L".m4v", L".mov", L".webm", L".mkv" })) {
            error = "scene video is missing or outside the Graffiti folder";
            return false;
        }
        out.start = Finite(j.value("start", 0.0), 0.0, 24.0 * 3600.0, 0.0);
        out.end = Finite(j.value("end", 0.0), 0.0, 24.0 * 3600.0, 0.0);
        if (out.end > 0.0 && out.end - out.start < kMinClipSeconds) {
            error = "the selected clip is too short";
            return false;
        }
        out.fit = j.value("fit", std::string("fill")) == "fit";
    } catch (const std::exception&) {
        error = "scene file has invalid field types";
        return false;
    }
    return true;
}


// ---- Decoded frame ----

struct Frame {
    ComPtr<IMFSample> sample;
    double t = 0.0;          // playback time in seconds (continuous across loops)
    UINT width = 0, height = 0;   // coded frame size (even)
    LONG stride = 0;              // CPU frames only
    bool tenBit = false;          // P010 instead of NV12
    float crop[4] = { 0, 0, 1, 1 };   // visible area in uv: x, y, w, h
    bool passStart = false;           // first frame of a loop pass
};

struct alignas(16) VideoCB {
    float scale[2];
    float rotation;
    float pad;
    float yuvR[4];
    float yuvG[4];
    float yuvB[4];
    float crop[4];
};

// Rows of rgb = M * (y, u, v) + offset for the file's colour matrix and range.
void BuildYuvMatrix(UINT32 matrix, bool fullRange, float r[4], float g[4], float b[4]) {
    double kr, kg1, kg2, kb;   // R = Y + kr*V; G = Y - kg1*U - kg2*V; B = Y + kb*U
    switch (matrix) {
    case MFVideoTransferMatrix_BT601:     kr = 1.402;  kg1 = 0.344136; kg2 = 0.714136; kb = 1.772;  break;
    case MFVideoTransferMatrix_BT2020_10:
    case MFVideoTransferMatrix_BT2020_12: kr = 1.4746; kg1 = 0.164553; kg2 = 0.571353; kb = 1.8814; break;
    default:                              kr = 1.5748; kg1 = 0.187324; kg2 = 0.468124; kb = 1.8556; break;
    }
    const double ys = fullRange ? 1.0 : 255.0 / 219.0;
    const double cs = fullRange ? 1.0 : 255.0 / 224.0;
    const double yo = fullRange ? 0.0 : 16.0 / 255.0;
    const double co = 128.0 / 255.0;
    const double y0 = -ys * yo;
    r[0] = static_cast<float>(ys); r[1] = 0.0f;                              r[2] = static_cast<float>(kr * cs);
    r[3] = static_cast<float>(y0 - kr * cs * co);
    g[0] = static_cast<float>(ys); g[1] = static_cast<float>(-kg1 * cs);     g[2] = static_cast<float>(-kg2 * cs);
    g[3] = static_cast<float>(y0 + (kg1 + kg2) * cs * co);
    b[0] = static_cast<float>(ys); b[1] = static_cast<float>(kb * cs);       b[2] = 0.0f;
    b[3] = static_cast<float>(y0 - kb * cs * co);
}

// ---- Plugin ----

class LiveWallpaper {
public:
    void Initialize(RendererContext* ctx);
    void Shutdown();
    void Render();
    void OnWallpaperChanged(const WallpaperLayers* layers);
    void OnSettingChanged(const char* key, float value);
    void OnResume() { m_lastTick = {}; }
    bool WantsFrame();
    bool IsContentReady() const { return m_hasFrame; }
    std::string Status();

private:
    struct Reader {
        ComPtr<IMFSourceReader> reader;
        UINT width = 0, height = 0;   // coded frame size
        LONG stride = 0;
        bool tenBit = false;
        float crop[4] = { 0, 0, 1, 1 };
    };
    // A reader that is being moved to the trim start, ready once it holds the
    // first frame there.
    struct Cue {
        Reader rd;
        bool opened = false;
        bool seeked = false;
        bool ready = false;
        Frame first;
        LONGLONG firstTs = 0;
    };
    enum class ReadResult { Frame, EndOfStream, Error };

    // Decode thread
    void DecodeThread(LiveConfig config);
    bool OpenReader(Reader& r, const LiveConfig& c, bool first, std::string& err);
    void ReadFormat(Reader& r);
    ReadResult ReadOne(Reader& r, ComPtr<IMFSample>& sample, LONGLONG& ts, LONGLONG& dur, std::string& err);
    bool AdvanceCue(Cue& cue, const LiveConfig& c, LONGLONG startHns, std::string& err);
    Frame MakeFrame(const Reader& r, ComPtr<IMFSample> sample) const;
    void SetError(const std::string& e);
    void StopDecoder();

    // Render thread
    bool EnsureTextures(const Frame& f, bool gpu);
    bool UploadFrame(const Frame& f);
    void ReleaseTextures();

    RendererContext* m_ctx = nullptr;
    ID3D11Device* m_device = nullptr;
    ID3D11DeviceContext* m_context = nullptr;
    bool m_mfStarted = false;
    UINT m_resetToken = 0;
    ComPtr<IMFDXGIDeviceManager> m_dxgiManager;
    std::atomic<bool> m_useGpu{ true };

    ComPtr<ID3D11VertexShader> m_vs;
    ComPtr<ID3D11PixelShader> m_ps;
    ComPtr<ID3D11SamplerState> m_sampler;
    ComPtr<ID3D11Buffer> m_cb;
    ComPtr<ID3D11RasterizerState> m_raster;
    ComPtr<ID3D11BlendState> m_blend;
    ComPtr<ID3D11DepthStencilState> m_depth;

    // The shown frame: one NV12/P010 texture (GPU decode) or two plane
    // textures (software decode), always read through two views.
    ComPtr<ID3D11Texture2D> m_frameTex;
    ComPtr<ID3D11Texture2D> m_lumaTex;
    ComPtr<ID3D11Texture2D> m_chromaTex;
    ComPtr<ID3D11ShaderResourceView> m_lumaSRV;
    ComPtr<ID3D11ShaderResourceView> m_chromaSRV;
    UINT m_frameW = 0, m_frameH = 0;
    bool m_frameTenBit = false;
    bool m_frameGpu = false;
    float m_crop[4] = { 0, 0, 1, 1 };
    bool m_hasFrame = false;
    bool m_dirty = false;

    // Shared with the decode thread (m_mx)
    std::mutex m_mx;
    std::condition_variable m_cv;
    std::deque<Frame> m_queue;
    std::string m_status = "idle";
    double m_displayAspect = 16.0 / 9.0;   // upright width / height
    int m_rotation = 0;                    // clockwise quarter turns
    float m_yuv[3][4] = {};

    std::thread m_thread;
    std::atomic<bool> m_stop{ false };
    LiveConfig m_config;
    bool m_haveConfig = false;

    // Playback clock (render thread)
    double m_clock = 0.0;
    bool m_clockStarted = false;
    std::chrono::steady_clock::time_point m_lastTick{};
};

LiveWallpaper* g_plugin = nullptr;

void LiveWallpaper::Initialize(RendererContext* ctx) {
    m_ctx = ctx;
    m_device = ctx ? ctx->device : nullptr;
    m_context = ctx ? ctx->context : nullptr;
    if (!m_device || !m_context) { m_status = "error: no graphics device"; return; }

    if (SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_LITE))) m_mfStarted = true;
    else { m_status = "error: Media Foundation is not available"; return; }

    // Hardware decode needs the device to accept video work, to be safe for
    // Media Foundation's threads, and to sample NV12 in shaders.
    UINT nv12 = 0;
    const bool canSampleNv12 = SUCCEEDED(m_device->CheckFormatSupport(DXGI_FORMAT_NV12, &nv12)) &&
                               (nv12 & D3D11_FORMAT_SUPPORT_SHADER_SAMPLE);
    ComPtr<ID3D11VideoDevice> video;
    // GRAFFITI_LIVE_SOFTWARE=1 forces software decoding (troubleshooting a
    // video driver, and testing the CPU path on machines that have one).
    const bool forceSoftware = GetEnvironmentVariableW(L"GRAFFITI_LIVE_SOFTWARE", nullptr, 0) != 0;
    m_useGpu = !forceSoftware && canSampleNv12 && SUCCEEDED(m_device->QueryInterface(IID_PPV_ARGS(&video)));
    if (m_useGpu) {
        ComPtr<ID3D10Multithread> mt;
        if (SUCCEEDED(m_device->QueryInterface(IID_PPV_ARGS(&mt)))) mt->SetMultithreadProtected(TRUE);
        if (FAILED(MFCreateDXGIDeviceManager(&m_resetToken, &m_dxgiManager)) ||
            FAILED(m_dxgiManager->ResetDevice(m_device, m_resetToken))) {
            m_dxgiManager.Reset();
            m_useGpu = false;
        }
    }

    const std::wstring dir = PluginDirectory();
    std::vector<char> vs, ps;
    if (!ReadBlob(dir + L"\\LW_FullscreenVS.cso", vs, 1 << 20) || !ReadBlob(dir + L"\\LW_VideoPS.cso", ps, 1 << 20) ||
        FAILED(m_device->CreateVertexShader(vs.data(), vs.size(), nullptr, &m_vs)) ||
        FAILED(m_device->CreatePixelShader(ps.data(), ps.size(), nullptr, &m_ps))) {
        m_status = "error: video shaders are missing";
        return;
    }

    D3D11_SAMPLER_DESC sd = {};
    sd.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
    sd.AddressU = sd.AddressV = sd.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    sd.MaxLOD = D3D11_FLOAT32_MAX;
    D3D11_BUFFER_DESC bd = {};
    bd.ByteWidth = sizeof(VideoCB);
    bd.Usage = D3D11_USAGE_DEFAULT;
    bd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    D3D11_RASTERIZER_DESC rd = {};
    rd.FillMode = D3D11_FILL_SOLID;
    rd.CullMode = D3D11_CULL_NONE;
    rd.DepthClipEnable = TRUE;
    D3D11_BLEND_DESC bld = {};
    bld.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
    D3D11_DEPTH_STENCIL_DESC dsd = {};
    dsd.DepthEnable = FALSE;
    if (FAILED(m_device->CreateSamplerState(&sd, &m_sampler)) || FAILED(m_device->CreateBuffer(&bd, nullptr, &m_cb)) ||
        FAILED(m_device->CreateRasterizerState(&rd, &m_raster)) || FAILED(m_device->CreateBlendState(&bld, &m_blend)) ||
        FAILED(m_device->CreateDepthStencilState(&dsd, &m_depth))) {
        m_status = "error: could not create render states";
        return;
    }
    BuildYuvMatrix(MFVideoTransferMatrix_BT709, false, m_yuv[0], m_yuv[1], m_yuv[2]);
    m_status = "idle";
}

void LiveWallpaper::StopDecoder() {
    if (m_thread.joinable()) {
        m_stop = true;
        m_cv.notify_all();
        m_thread.join();
    }
    m_stop = false;
    std::lock_guard<std::mutex> lock(m_mx);
    m_queue.clear();
}

void LiveWallpaper::ReleaseTextures() {
    m_lumaSRV.Reset();
    m_chromaSRV.Reset();
    m_frameTex.Reset();
    m_lumaTex.Reset();
    m_chromaTex.Reset();
    m_frameW = m_frameH = 0;
}

void LiveWallpaper::Shutdown() {
    StopDecoder();
    if (m_context) {
        ID3D11ShaderResourceView* nullSrv[2] = { nullptr, nullptr };
        m_context->PSSetShaderResources(0, 2, nullSrv);
    }
    ReleaseTextures();
    m_vs.Reset(); m_ps.Reset(); m_sampler.Reset(); m_cb.Reset();
    m_raster.Reset(); m_blend.Reset(); m_depth.Reset();
    m_dxgiManager.Reset();
    if (m_mfStarted) { MFShutdown(); m_mfStarted = false; }
    m_hasFrame = false;
    m_haveConfig = false;
    m_device = nullptr;
    m_context = nullptr;
}

void LiveWallpaper::SetError(const std::string& e) {
    std::lock_guard<std::mutex> lock(m_mx);
    m_status = "error: " + e;
}

std::string LiveWallpaper::Status() {
    std::lock_guard<std::mutex> lock(m_mx);
    return m_status;
}

void LiveWallpaper::OnWallpaperChanged(const WallpaperLayers* layers) {
    // The core replays the previous effect's image paths when switching
    // plugins; only a scene file is meaningful here.
    if (!layers || !EndsWithJson(layers->imagePathA) || !m_device || !m_vs) return;
    LiveConfig config;
    std::string error;
    if (!LoadScene(Utf8ToWide(layers->imagePathA), config, error)) {
        SetError(error);
        return;
    }
    const bool failed = Status().rfind("error", 0) == 0;
    if (m_haveConfig && config.SameClip(m_config) && m_thread.joinable() && !failed) {
        m_config.fit = config.fit;   // only the framing changed
        m_dirty = true;
        return;
    }
    StopDecoder();
    m_config = config;
    m_haveConfig = true;
    m_clockStarted = false;
    m_lastTick = {};
    {
        std::lock_guard<std::mutex> lock(m_mx);
        m_status = "loading";
    }
    m_thread = std::thread(&LiveWallpaper::DecodeThread, this, config);
}

void LiveWallpaper::OnSettingChanged(const char* key, float value) {
    if (!key || !std::isfinite(value)) return;
    if (strcmp(key, "live.fit") == 0) {
        m_config.fit = value > 0.5f;
        m_dirty = true;
    }
}

// ---- Decode thread ----

void LiveWallpaper::ReadFormat(Reader& r) {
    ComPtr<IMFMediaType> current;
    if (FAILED(r.reader->GetCurrentMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), &current))) return;
    UINT32 w = 0, h = 0;
    MFGetAttributeSize(current.Get(), MF_MT_FRAME_SIZE, &w, &h);
    GUID subtype = GUID_NULL;
    current->GetGUID(MF_MT_SUBTYPE, &subtype);
    r.width = w & ~1u;
    r.height = h & ~1u;
    r.tenBit = subtype == MFVideoFormat_P010;
    r.stride = static_cast<LONG>(MFGetAttributeUINT32(current.Get(), MF_MT_DEFAULT_STRIDE, w * (r.tenBit ? 2 : 1)));
    r.crop[0] = r.crop[1] = 0.0f;
    r.crop[2] = r.crop[3] = 1.0f;
    MFVideoArea area = {};
    if (w && h && SUCCEEDED(current->GetBlob(MF_MT_MINIMUM_DISPLAY_APERTURE, reinterpret_cast<UINT8*>(&area),
                                             sizeof(area), nullptr))) {
        const double x = area.OffsetX.value + area.OffsetX.fract / 65536.0;
        const double y = area.OffsetY.value + area.OffsetY.fract / 65536.0;
        if (area.Area.cx > 0 && area.Area.cy > 0 && x >= 0 && y >= 0 && x + area.Area.cx <= w && y + area.Area.cy <= h) {
            r.crop[0] = static_cast<float>(x / w);
            r.crop[1] = static_cast<float>(y / h);
            r.crop[2] = static_cast<float>(static_cast<double>(area.Area.cx) / w);
            r.crop[3] = static_cast<float>(static_cast<double>(area.Area.cy) / h);
        }
    }
}

bool LiveWallpaper::OpenReader(Reader& r, const LiveConfig& c, bool first, std::string& err) {
    const bool gpu = m_useGpu && m_dxgiManager;
    ComPtr<IMFMediaType> native;
    UINT32 nw = 0, nh = 0;
    HRESULT hr = E_FAIL;
    // Decoders normally output NV12/P010 themselves. Only when one does not
    // is the reader asked to convert (that adds a video processor and its own
    // surfaces, so it is not the default).
    for (int convert = 0; convert < 2 && FAILED(hr); ++convert) {
        r = Reader{};
        ComPtr<IMFAttributes> attr;
        if (FAILED(MFCreateAttributes(&attr, 4))) { err = "out of memory"; return false; }
        if (gpu) {
            attr->SetUnknown(MF_SOURCE_READER_D3D_MANAGER, m_dxgiManager.Get());
            attr->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
        }
        if (convert)
            attr->SetUINT32(gpu ? MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING
                                : MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, TRUE);
        hr = MFCreateSourceReaderFromURL(c.videoPath.c_str(), attr.Get(), &r.reader);
        if (FAILED(hr)) { err = HrText("the video could not be opened", hr); return false; }

        r.reader->SetStreamSelection(static_cast<DWORD>(MF_SOURCE_READER_ALL_STREAMS), FALSE);
        hr = r.reader->SetStreamSelection(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), TRUE);
        if (FAILED(hr)) { err = "the file has no video track"; return false; }

        native.Reset();
        hr = r.reader->GetNativeMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), 0, &native);
        if (FAILED(hr)) { err = HrText("the video format could not be read", hr); return false; }
        MFGetAttributeSize(native.Get(), MF_MT_FRAME_SIZE, &nw, &nh);
        if (nw == 0 || nh == 0 || nw > 16384 || nh > 16384) { err = "the video has an invalid frame size"; return false; }

        // 10-bit sources keep their precision (P010); everything else is NV12.
        // HEVC Main10 and VP9 profile 2 are both profile 2 in MF_MT_VIDEO_PROFILE.
        GUID codec = GUID_NULL;
        native->GetGUID(MF_MT_SUBTYPE, &codec);
        const bool tenBit = (codec == MFVideoFormat_HEVC || codec == MFVideoFormat_VP90) &&
                            MFGetAttributeUINT32(native.Get(), MF_MT_VIDEO_PROFILE, 0) == 2;
        const GUID order[2] = { tenBit ? MFVideoFormat_P010 : MFVideoFormat_NV12,
                                tenBit ? MFVideoFormat_NV12 : MFVideoFormat_P010 };
        hr = E_FAIL;
        for (const GUID& sub : order) {
            ComPtr<IMFMediaType> out;
            if (FAILED(MFCreateMediaType(&out))) break;
            out->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
            out->SetGUID(MF_MT_SUBTYPE, sub);
            hr = r.reader->SetCurrentMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), nullptr, out.Get());
            if (SUCCEEDED(hr)) break;
        }
    }
    if (FAILED(hr)) { err = HrText("this video format is not supported", hr); return false; }
    ReadFormat(r);
    if (r.width < 2 || r.height < 2) { err = "the video has an invalid frame size"; return false; }

    if (first) {
        UINT32 parN = 1, parD = 1;
        if (FAILED(MFGetAttributeRatio(native.Get(), MF_MT_PIXEL_ASPECT_RATIO, &parN, &parD)) || !parN || !parD)
            parN = parD = 1;
        const int quarter = static_cast<int>((MFGetAttributeUINT32(native.Get(), MF_MT_VIDEO_ROTATION, 0) % 360) / 90);
        const double visW = static_cast<double>(r.width) * r.crop[2] * parN / parD;
        const double visH = static_cast<double>(r.height) * r.crop[3];
        UINT32 matrix = MFGetAttributeUINT32(native.Get(), MF_MT_YUV_MATRIX, MFVideoTransferMatrix_Unknown);
        if (matrix == MFVideoTransferMatrix_Unknown)
            matrix = nh >= 720 ? MFVideoTransferMatrix_BT709 : MFVideoTransferMatrix_BT601;
        const bool fullRange =
            MFGetAttributeUINT32(native.Get(), MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235) == MFNominalRange_0_255;
        std::lock_guard<std::mutex> lock(m_mx);
        m_rotation = quarter;
        m_displayAspect = (quarter % 2) ? visH / visW : visW / visH;
        BuildYuvMatrix(matrix, fullRange, m_yuv[0], m_yuv[1], m_yuv[2]);
    }
    return true;
}

LiveWallpaper::ReadResult LiveWallpaper::ReadOne(Reader& r, ComPtr<IMFSample>& sample, LONGLONG& ts, LONGLONG& dur,
                                                 std::string& err) {
    for (int tries = 0; tries < 64; ++tries) {   // skips stream ticks / format notices
        DWORD stream = 0, flags = 0;
        sample.Reset();
        HRESULT hr = r.reader->ReadSample(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), 0, &stream, &flags,
                                          &ts, &sample);
        if (FAILED(hr) || (flags & MF_SOURCE_READERF_ERROR)) {
            err = HrText("the video could not be decoded", FAILED(hr) ? hr : E_FAIL);
            return ReadResult::Error;
        }
        if (flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED) ReadFormat(r);
        if (flags & MF_SOURCE_READERF_ENDOFSTREAM) return ReadResult::EndOfStream;
        if (!sample) continue;
        dur = 0;
        sample->GetSampleDuration(&dur);
        return ReadResult::Frame;
    }
    err = "the video stopped producing frames";
    return ReadResult::Error;
}

Frame LiveWallpaper::MakeFrame(const Reader& r, ComPtr<IMFSample> sample) const {
    Frame f;
    f.sample = std::move(sample);
    f.width = r.width;
    f.height = r.height;
    f.stride = r.stride;
    f.tenBit = r.tenBit;
    std::copy(r.crop, r.crop + 4, f.crop);
    return f;
}

// One step of moving a reader to the trim start: open, seek, or decode one
// frame. Steps are small so the playing reader is never starved for long.
bool LiveWallpaper::AdvanceCue(Cue& cue, const LiveConfig& c, LONGLONG startHns, std::string& err) {
    if (!cue.opened) {
        if (!OpenReader(cue.rd, c, false, err)) return false;
        cue.opened = true;
        return true;
    }
    if (!cue.seeked) {
        PROPVARIANT pos;
        PropVariantInit(&pos);
        pos.vt = VT_I8;
        pos.hVal.QuadPart = startHns;
        const HRESULT hr = cue.rd.reader->SetCurrentPosition(GUID_NULL, pos);
        if (FAILED(hr)) { err = HrText("the video cannot be looped (seek failed)", hr); return false; }
        cue.seeked = true;
        return true;
    }
    ComPtr<IMFSample> sample;
    LONGLONG ts = 0, dur = 0;
    switch (ReadOne(cue.rd, sample, ts, dur, err)) {
    case ReadResult::Error: return false;
    case ReadResult::EndOfStream: err = "the clip start is past the end of the video"; return false;
    case ReadResult::Frame:
        if (ts + std::max<LONGLONG>(dur, 1) > startHns) {   // the frame showing at the start time
            cue.first = MakeFrame(cue.rd, std::move(sample));
            cue.firstTs = ts;
            cue.ready = true;
        }
        return true;
    }
    return true;
}

void LiveWallpaper::DecodeThread(LiveConfig config) {
    const HRESULT coHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    std::string err;
    auto fail = [&](const std::string& e) { SetError(e); };

    do {
        Cue current;
        if (!OpenReader(current.rd, config, true, err)) {
            // Hardware decode can fail on some drivers; retry in software once.
            if (!m_useGpu) { fail(err); break; }
            m_useGpu = false;
            err.clear();
            if (!OpenReader(current.rd, config, true, err)) { fail(err); break; }
        }
        current.opened = true;

        PROPVARIANT var;
        PropVariantInit(&var);
        LONGLONG durationHns = 0;
        if (SUCCEEDED(current.rd.reader->GetPresentationAttribute(static_cast<DWORD>(MF_SOURCE_READER_MEDIASOURCE),
                                                                   MF_PD_DURATION, &var))) {
            durationHns = static_cast<LONGLONG>(var.uhVal.QuadPart);
            PropVariantClear(&var);
        }
        const LONGLONG startHns = static_cast<LONGLONG>(config.start * kHns);
        LONGLONG endHns = config.end > 0.0 ? static_cast<LONGLONG>(config.end * kHns) : durationHns;
        if (durationHns > 0) endHns = std::min(endHns, durationHns);
        if (endHns <= 0) endHns = LLONG_MAX;   // unknown length: loop at the end of the stream
        if (endHns != LLONG_MAX && endHns - startHns < static_cast<LONGLONG>(kMinClipSeconds * kHns)) {
            fail("the selected clip is outside the video");
            break;
        }
        const double clipSeconds = endHns == LLONG_MAX ? 1e9 : static_cast<double>(endHns - startHns) / kHns;

        current.seeked = startHns == 0;   // a fresh reader is already at 0
        bool ok = true;
        while (ok && !current.ready && !m_stop) ok = AdvanceCue(current, config, startHns, err);
        if (!ok) { fail(err); break; }
        if (m_stop) break;

        // Looping. By default one decoder seeks back to the trim start at
        // the end of each pass, holding the last frame meanwhile. When that
        // seek is slow enough to notice (a start far from a keyframe) and the
        // video is small enough, a second decoder waits at the start instead
        // and the two take turns. A second 4K decoder would cost hundreds of
        // MB of shared memory, so large videos always use one.
        const bool spareAffordable = static_cast<UINT64>(current.rd.width) * current.rd.height <= kSparePixelLimit;
        bool useSpare = false;
        Reader active = std::move(current.rd);
        Frame pending = std::move(current.first);
        pending.passStart = true;
        LONGLONG pendingTs = current.firstTs;
        double loopBase = 0.0;          // playback seconds at the start of this pass
        LONGLONG lastEndTs = pendingTs; // end of the newest frame in this pass
        Cue spare;

        while (!m_stop && ok) {
            // 1. Hand the next frame to the render thread when there is room.
            {
                std::lock_guard<std::mutex> lock(m_mx);
                if (pending.sample && m_queue.size() < kMaxQueued) {
                    pending.t = loopBase + std::max(0.0, static_cast<double>(pendingTs - startHns) / kHns);
                    m_queue.push_back(std::move(pending));
                    pending = Frame{};
                    if (m_status != "ready") m_status = "ready";
                }
            }

            // 2. With two decoders, prepare the spare near the end of the pass.
            const double passPos = static_cast<double>(lastEndTs - startHns) / kHns;
            const bool needSpare = useSpare && clipSeconds - passPos <= kSpareLeadSeconds;
            if (pending.sample) {
                if (needSpare && !spare.ready) {
                    ok = AdvanceCue(spare, config, startHns, err);
                    continue;
                }
                std::unique_lock<std::mutex> lock(m_mx);
                m_cv.wait_for(lock, std::chrono::milliseconds(20),
                              [&] { return m_stop.load() || m_queue.size() < kMaxQueued; });
                continue;
            }

            // 3. Decode the next frame of this pass.
            ComPtr<IMFSample> sample;
            LONGLONG ts = 0, dur = 0;
            const ReadResult rr = ReadOne(active, sample, ts, dur, err);
            if (rr == ReadResult::Error) { ok = false; break; }
            if (rr == ReadResult::Frame && ts < endHns) {
                pending = MakeFrame(active, std::move(sample));
                pendingTs = ts;
                lastEndTs = ts + std::max<LONGLONG>(dur, 1);
                continue;
            }
            sample.Reset();

            // 4. End of the clip.
            loopBase += std::max(0.04, static_cast<double>(std::min(lastEndTs, endHns) - startHns) / kHns);
            if (useSpare) {
                // Swap; the finished reader becomes the next spare.
                while (ok && !spare.ready && !m_stop) ok = AdvanceCue(spare, config, startHns, err);
                if (!ok || m_stop) break;
                Reader previous = std::move(active);
                active = std::move(spare.rd);
                pending = std::move(spare.first);
                pendingTs = spare.firstTs;
                spare = Cue{};
                spare.rd = std::move(previous);
                spare.opened = true;
            } else {
                // Seek the only reader back, and time how long that takes.
                const auto t0 = std::chrono::steady_clock::now();
                Cue again;
                again.rd = std::move(active);
                again.opened = true;
                while (ok && !again.ready && !m_stop) ok = AdvanceCue(again, config, startHns, err);
                if (!ok || m_stop) break;
                const double stall = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
                active = std::move(again.rd);
                pending = std::move(again.first);
                pendingTs = again.firstTs;
                if (stall > kSlowSeekSeconds && spareAffordable) useSpare = true;
            }
            pending.passStart = true;
            lastEndTs = pendingTs;
        }
        if (!ok) fail(err);
    } while (false);

    if (SUCCEEDED(coHr)) CoUninitialize();
}

// ---- Render thread ----

bool LiveWallpaper::EnsureTextures(const Frame& f, bool gpu) {
    if (m_lumaSRV && f.width == m_frameW && f.height == m_frameH && f.tenBit == m_frameTenBit && gpu == m_frameGpu)
        return true;
    ReleaseTextures();
    const DXGI_FORMAT lumaFmt = f.tenBit ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R8_UNORM;
    const DXGI_FORMAT chromaFmt = f.tenBit ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R8G8_UNORM;
    D3D11_TEXTURE2D_DESC td = {};
    td.MipLevels = 1;
    td.ArraySize = 1;
    td.SampleDesc.Count = 1;
    td.Usage = D3D11_USAGE_DEFAULT;
    td.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    D3D11_SHADER_RESOURCE_VIEW_DESC sv = {};
    sv.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    sv.Texture2D.MipLevels = 1;
    bool ok;
    if (gpu) {
        td.Width = f.width;
        td.Height = f.height;
        td.Format = f.tenBit ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12;
        ok = SUCCEEDED(m_device->CreateTexture2D(&td, nullptr, &m_frameTex));
        sv.Format = lumaFmt;
        ok = ok && SUCCEEDED(m_device->CreateShaderResourceView(m_frameTex.Get(), &sv, &m_lumaSRV));
        sv.Format = chromaFmt;
        ok = ok && SUCCEEDED(m_device->CreateShaderResourceView(m_frameTex.Get(), &sv, &m_chromaSRV));
    } else {
        td.Width = f.width;
        td.Height = f.height;
        td.Format = lumaFmt;
        ok = SUCCEEDED(m_device->CreateTexture2D(&td, nullptr, &m_lumaTex)) &&
             SUCCEEDED(m_device->CreateShaderResourceView(m_lumaTex.Get(), nullptr, &m_lumaSRV));
        td.Width = f.width / 2;
        td.Height = f.height / 2;
        td.Format = chromaFmt;
        ok = ok && SUCCEEDED(m_device->CreateTexture2D(&td, nullptr, &m_chromaTex)) &&
             SUCCEEDED(m_device->CreateShaderResourceView(m_chromaTex.Get(), nullptr, &m_chromaSRV));
    }
    if (!ok) { ReleaseTextures(); return false; }
    m_frameW = f.width;
    m_frameH = f.height;
    m_frameTenBit = f.tenBit;
    m_frameGpu = gpu;
    return true;
}

bool LiveWallpaper::UploadFrame(const Frame& f) {
    ComPtr<IMFMediaBuffer> buffer;
    if (!f.sample || f.width < 2 || f.height < 2 || FAILED(f.sample->GetBufferByIndex(0, &buffer))) return false;

    ComPtr<IMFDXGIBuffer> dxgi;
    if (SUCCEEDED(buffer.As(&dxgi))) {
        ComPtr<ID3D11Texture2D> src;
        UINT sub = 0;
        if (FAILED(dxgi->GetResource(IID_PPV_ARGS(&src))) || FAILED(dxgi->GetSubresourceIndex(&sub))) return false;
        D3D11_TEXTURE2D_DESC d = {};
        src->GetDesc(&d);
        if (d.Format != DXGI_FORMAT_NV12 && d.Format != DXGI_FORMAT_P010) return false;
        Frame sized;   // the decoder's texture may be padded (e.g. 1088 rows)
        sized.width = std::min(f.width, d.Width) & ~1u;
        sized.height = std::min(f.height, d.Height) & ~1u;
        sized.tenBit = d.Format == DXGI_FORMAT_P010;
        if (sized.width < 2 || sized.height < 2) return false;
        if (!EnsureTextures(sized, true)) return false;
        D3D11_BOX box = { 0, 0, 0, sized.width, sized.height, 1 };
        m_context->CopySubresourceRegion(m_frameTex.Get(), 0, 0, 0, 0, src.Get(), sub, &box);
        return true;
    }

    // Software decode: Y plane followed by the interleaved UV plane.
    if (!EnsureTextures(f, false)) return false;
    const size_t bpp = f.tenBit ? 2 : 1;
    const size_t rowBytes = static_cast<size_t>(f.width) * bpp;
    ComPtr<IMF2DBuffer> buf2d;
    BYTE* scan0 = nullptr;
    LONG pitch = 0;
    BYTE* data = nullptr;
    DWORD maxLen = 0, len = 0;
    const bool locked2d = SUCCEEDED(buffer.As(&buf2d)) && SUCCEEDED(buf2d->Lock2D(&scan0, &pitch));
    if (!locked2d) {
        if (FAILED(buffer->Lock(&data, &maxLen, &len))) return false;
        scan0 = data;
        pitch = f.stride != 0 ? f.stride : static_cast<LONG>(rowBytes);
    }
    bool ok = pitch > 0 && static_cast<size_t>(pitch) >= rowBytes &&
              (locked2d || len >= static_cast<size_t>(pitch) * f.height * 3 / 2);
    if (ok) {
        m_context->UpdateSubresource(m_lumaTex.Get(), 0, nullptr, scan0, static_cast<UINT>(pitch), 0);
        m_context->UpdateSubresource(m_chromaTex.Get(), 0, nullptr, scan0 + static_cast<size_t>(pitch) * f.height,
                                     static_cast<UINT>(pitch), 0);
    }
    if (locked2d) buf2d->Unlock2D();
    else buffer->Unlock();
    return ok;
}

bool LiveWallpaper::WantsFrame() {
    const auto now = std::chrono::steady_clock::now();
    if (m_lastTick != std::chrono::steady_clock::time_point{}) {
        const double dt = std::chrono::duration<double>(now - m_lastTick).count();
        if (m_clockStarted && dt > 0.0 && dt < kPauseGapSeconds) m_clock += dt;   // longer = was paused
    }
    m_lastTick = now;
    if (m_dirty) return true;
    std::lock_guard<std::mutex> lock(m_mx);
    return !m_queue.empty() && (!m_clockStarted || m_queue.front().t <= m_clock);
}

void LiveWallpaper::Render() {
    if (!m_ctx || !m_ps) return;
    ID3D11RenderTargetView* rtv = m_ctx->mainRenderTargetView;
    if (!rtv) return;

    // Take the newest frame that is due (older due frames are skipped).
    Frame frame;
    {
        std::lock_guard<std::mutex> lock(m_mx);
        while (m_queue.size() > 1 && m_clockStarted && m_queue[1].t <= m_clock && !m_queue[0].passStart &&
               !m_queue[1].passStart)
            m_queue.pop_front();
        if (!m_queue.empty() && (!m_clockStarted || m_queue.front().t <= m_clock)) {
            frame = std::move(m_queue.front());
            m_queue.pop_front();
        }
    }
    if (frame.sample) {
        m_cv.notify_all();
        // Re-base the clock on the first frame, after a decoder stall, and
        // when a loop pass starts late (the last frame was held while the
        // decoder went back; skipping the new pass's first frames would look
        // worse than that short hold).
        if (!m_clockStarted || m_clock - frame.t > kResyncLateSeconds || (frame.passStart && m_clock > frame.t)) {
            m_clock = frame.t;
            m_clockStarted = true;
        }
        if (UploadFrame(frame)) {
            m_hasFrame = true;
            std::copy(frame.crop, frame.crop + 4, m_crop);
        }
        frame.sample.Reset();   // give the surface back to the decoder
    }
    m_dirty = false;
    if (!m_hasFrame || !m_lumaSRV) return;

    // Back buffer size (tracks display/resolution changes).
    ComPtr<ID3D11Resource> res;
    rtv->GetResource(&res);
    ComPtr<ID3D11Texture2D> bb;
    D3D11_TEXTURE2D_DESC bbd = {};
    if (!res || FAILED(res.As(&bb))) return;
    bb->GetDesc(&bbd);
    const float sw = static_cast<float>(std::max(1u, bbd.Width));
    const float sh = static_cast<float>(std::max(1u, bbd.Height));

    VideoCB cb = {};
    double aspect;
    {
        std::lock_guard<std::mutex> lock(m_mx);
        aspect = m_displayAspect;
        cb.rotation = static_cast<float>(m_rotation);
        std::copy(m_yuv[0], m_yuv[0] + 4, cb.yuvR);
        std::copy(m_yuv[1], m_yuv[1] + 4, cb.yuvG);
        std::copy(m_yuv[2], m_yuv[2] + 4, cb.yuvB);
    }
    const double screenAspect = sw / sh;
    const bool wider = aspect > screenAspect;
    if (!m_config.fit) {   // fill: crop the overflowing axis
        cb.scale[0] = wider ? static_cast<float>(screenAspect / aspect) : 1.0f;
        cb.scale[1] = wider ? 1.0f : static_cast<float>(aspect / screenAspect);
    } else {               // fit: letterbox the short axis
        cb.scale[0] = wider ? 1.0f : static_cast<float>(screenAspect / aspect);
        cb.scale[1] = wider ? static_cast<float>(aspect / screenAspect) : 1.0f;
    }
    std::copy(m_crop, m_crop + 4, cb.crop);
    m_context->UpdateSubresource(m_cb.Get(), 0, nullptr, &cb, 0, 0);

    D3D11_VIEWPORT vp = { 0.0f, 0.0f, sw, sh, 0.0f, 1.0f };
    m_context->OMSetRenderTargets(1, &rtv, nullptr);
    m_context->OMSetBlendState(m_blend.Get(), nullptr, 0xFFFFFFFF);
    m_context->OMSetDepthStencilState(m_depth.Get(), 0);
    m_context->RSSetState(m_raster.Get());
    m_context->RSSetViewports(1, &vp);
    m_context->IASetInputLayout(nullptr);
    m_context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    m_context->VSSetShader(m_vs.Get(), nullptr, 0);
    m_context->PSSetShader(m_ps.Get(), nullptr, 0);
    ID3D11ShaderResourceView* srvs[2] = { m_lumaSRV.Get(), m_chromaSRV.Get() };
    m_context->PSSetShaderResources(0, 2, srvs);
    ID3D11SamplerState* samp = m_sampler.Get();
    m_context->PSSetSamplers(0, 1, &samp);
    ID3D11Buffer* cbuf = m_cb.Get();
    m_context->PSSetConstantBuffers(0, 1, &cbuf);
    m_context->Draw(3, 0);
    ID3D11ShaderResourceView* nullSrv[2] = { nullptr, nullptr };
    m_context->PSSetShaderResources(0, 2, nullSrv);
}

// ---- C entry points ----

void P_Initialize(RendererContext* ctx) {
    if (!g_plugin) g_plugin = new LiveWallpaper();
    g_plugin->Initialize(ctx);
}
void P_Update(float) {}
void P_Render() { if (g_plugin) g_plugin->Render(); }
void P_Shutdown() {
    if (g_plugin) {
        g_plugin->Shutdown();
        delete g_plugin;
        g_plugin = nullptr;
    }
}
void P_OnMouseMove(int, int) {}
void P_OnWallpaperChanged(const WallpaperLayers* layers) { if (g_plugin) g_plugin->OnWallpaperChanged(layers); }
void P_OnMonitorChanged(const MonitorInfo*) {}
void P_OnQualityTierChanged(const QualityTier*) {}
void P_LoadSettings(const char*) {}
void P_SaveSettings(const char*) {}
void P_OnSettingChanged(const char* key, float value) { if (g_plugin) g_plugin->OnSettingChanged(key, value); }
void P_OnResume() { if (g_plugin) g_plugin->OnResume(); }

} // namespace

extern "C" {

__declspec(dllexport) IEffectPlugin* CreateEffectPlugin() {
    static IEffectPlugin plugin = {
        P_Initialize, P_Update, P_Render, P_Shutdown, P_OnMouseMove, P_OnWallpaperChanged,
        P_OnMonitorChanged, P_OnQualityTierChanged, P_LoadSettings, P_SaveSettings,
        P_OnSettingChanged, P_OnResume,
    };
    return &plugin;
}

// Draw only when a new video frame is due.
__declspec(dllexport) int GraffitiPlugin_WantsFrame() {
    return g_plugin && g_plugin->WantsFrame() ? 1 : 0;
}

// Frames are paced by the video itself: follow the display (VSync), and do not
// let the core's idle throttle slow playback down.
__declspec(dllexport) int GraffitiPlugin_FpsCap() { return 0; }

__declspec(dllexport) int GraffitiPlugin_IsContentReady() {
    return g_plugin && g_plugin->IsContentReady() ? 1 : 0;
}

__declspec(dllexport) int GraffitiPlugin_GetStatus(char* buffer, int capacity) {
    if (!buffer || capacity <= 0) return 0;
    const std::string status = g_plugin ? g_plugin->Status() : std::string("idle");
    const int n = static_cast<int>(std::min<size_t>(status.size(), static_cast<size_t>(capacity - 1)));
    for (int i = 0; i < n; ++i) {
        const unsigned char c = static_cast<unsigned char>(status[static_cast<size_t>(i)]);
        buffer[i] = (c >= 0x20 && c < 0x7F) ? static_cast<char>(c) : '?';
    }
    buffer[n] = '\0';
    return n;
}

} // extern "C"
