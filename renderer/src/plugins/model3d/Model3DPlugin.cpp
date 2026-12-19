// Model3DPlugin.cpp — interactive glTF model wallpaper for GraffitiRenderer.
//
// Runs inside the core renderer, so it inherits the core's desktop attachment
// (child of the icons host, z-ordered under SHELLDLL_DefView), power manager,
// FPS cap and resolution scale. It never touches WorkerW itself.
//
// Threading: all file IO, glTF parsing, image decoding and GPU resource
// creation happen on one persistent worker thread (ID3D11Device is
// free-threaded). The render thread only swaps finished results in, so the
// renderer window — which shares an input queue with Explorer's desktop —
// never stalls while a model loads.
//
// Efficiency: the plugin reports through GraffitiPlugin_WantsFrame whether a
// new frame is needed. With a still cursor and settled smoothing the core
// stops presenting, and the flip-model swap chain keeps the last image, so an
// idle 3D wallpaper costs ~0% GPU.

#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <DirectXMath.h>
#include <wrl/client.h>

#include <algorithm>
#include <cfloat>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "../interface/PluginAPI.h"
#include "GltfModel.h"
#include "ImageDecode.h"
#include "SceneConfig.h"

using Microsoft::WRL::ComPtr;
using namespace DirectX;

namespace {

// ---- Shared placement constants (mirrored in ui/src/model3d/placement.ts) ----
constexpr float kFovYDeg = 35.0f;
constexpr float kCameraDistance = 4.0f;
constexpr float kNear = 0.05f;
constexpr float kFar = 50.0f;
constexpr float kKeyLightScale = 2.5f;
const XMFLOAT3 kKeyLightDir = { -0.4472f, 0.7454f, 0.4954f };   // towards the light (unit)

// ---- GPU-side data ----
struct alignas(16) CBFrameData {
    XMFLOAT4X4 world;
    XMFLOAT4X4 viewProj;
    XMFLOAT4X4 normalMatrix;
    float cameraPos[4];
    float keyLightDir[4];
    float keyLightColor[4];
    float params[4];
};
static_assert(sizeof(CBFrameData) == 256, "CBFrame layout");

struct alignas(16) CBMaterialData {
    float baseColor[4];
    float emissive[4];
    float specular[4];
    float pbr[4];
    float pbr2[4];
    float pbr3[4];
    uint32_t flags[4];
    float uv[10][4];
};
static_assert(sizeof(CBMaterialData) == 272, "CBMaterial layout");

struct alignas(16) CBBackgroundData {
    float uvScaleOffset[4];
};

struct GpuGroup {
    uint32_t indexStart = 0;
    uint32_t indexCount = 0;
    uint32_t alphaMode = 0;
    bool doubleSided = false;
    XMFLOAT3 center = {};
    ComPtr<ID3D11Buffer> cb;
    ID3D11ShaderResourceView* srv[m3d::SLOT_COUNT] = {};   // owned by GpuModel::textures
};

struct GpuModel {
    ComPtr<ID3D11Buffer> vb;
    ComPtr<ID3D11Buffer> ib;
    std::vector<ComPtr<ID3D11ShaderResourceView>> textures;
    std::vector<GpuGroup> groups;
    XMFLOAT3 center = {};
    float radius = 1.0f;
    XMFLOAT3 boundsMin = {}, boundsMax = {};   // model-space box over every baked vertex
};

struct GpuBackground {
    ComPtr<ID3D11ShaderResourceView> srv;
    uint32_t width = 0;
    uint32_t height = 0;
};

struct LoadRequest {
    uint64_t generation = 0;
    std::wstring scenePath;
};

struct LoadResult {
    uint64_t generation = 0;
    bool sceneOk = false;
    m3d::SceneConfig config;
    std::unique_ptr<GpuModel> model;
    std::unique_ptr<GpuBackground> background;
    std::string error;
    std::string warnings;
};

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

bool ReadBlob(const std::wstring& path, std::vector<char>& out) {
    std::ifstream f(path, std::ios::binary | std::ios::ate);
    if (!f) return false;
    std::streamoff size = f.tellg();
    if (size <= 0 || size > 4 * 1024 * 1024) return false;
    out.resize(static_cast<size_t>(size));
    f.seekg(0);
    f.read(out.data(), size);
    return static_cast<bool>(f);
}

bool EndsWithJson(const char* path) {
    if (!path) return false;
    size_t n = std::strlen(path);
    return n > 5 && _stricmp(path + n - 5, ".json") == 0;
}

// ---------------------------------------------------------------------------
// Plugin state
// ---------------------------------------------------------------------------
class Model3D {
public:
    bool Initialize(const RendererContext* ctx);
    void Shutdown();
    void Update(float dt);
    void Render();
    void OnMouseMove(int x, int y);
    void OnWallpaperChanged(const WallpaperLayers* layers);
    void OnSettingChanged(const char* key, float value);
    void OnResume() { m_dirty = true; }

    // While a load is in flight the core must keep calling Render so the
    // finished result gets swapped in.
    bool WantsFrame() const { return m_dirty || m_animating || !m_ready || m_loading; }
    bool IsContentReady() const { return m_ready; }
    int FpsCap() const { return static_cast<int>(m_config.fps); }
    const std::string& Status() const { return m_status; }
    // Called by the core every loop iteration, also while drawing is paused
    // (desktop covered, fullscreen app), so a finished load is swapped in and
    // reported "ready" without waiting for the desktop to become visible.
    void Poll();

private:
    // Worker
    void WorkerMain();
    void RequestLoad(const std::wstring& scenePath);
    std::unique_ptr<LoadResult> DoLoad(const LoadRequest& req);
    std::unique_ptr<GpuModel> Upload(const m3d::Model& model, std::string& error);
    std::unique_ptr<GpuBackground> UploadBackground(const m3d::Image& img);
    void TakeResult();

    // Render thread
    bool CreatePipeline();
    bool EnsureTargets(int width, int height);
    void ReleaseTargets();
    void UpdateTarget();
    XMMATRIX ModelMatrix(float aspect) const { return ModelMatrix(aspect, m_yaw, m_pitch); }
    XMMATRIX ModelMatrix(float aspect, float yawDeg, float pitchDeg) const;

    const RendererContext* m_ctx = nullptr;   // core-owned; outlives the plugin
    ComPtr<ID3D11Device> m_device;
    ComPtr<ID3D11DeviceContext> m_context;

    ComPtr<ID3D11VertexShader> m_modelVS;
    ComPtr<ID3D11PixelShader> m_modelPS;
    ComPtr<ID3D11InputLayout> m_layout;
    ComPtr<ID3D11VertexShader> m_fullscreenVS;
    ComPtr<ID3D11PixelShader> m_backgroundPS;
    ComPtr<ID3D11PixelShader> m_compositePS;
    ComPtr<ID3D11Buffer> m_cbFrame;
    ComPtr<ID3D11Buffer> m_cbBackground;
    ComPtr<ID3D11SamplerState> m_samplerWrap;
    ComPtr<ID3D11SamplerState> m_samplerClamp;
    ComPtr<ID3D11RasterizerState> m_rsCullBack, m_rsCullFront, m_rsCullNone;
    ComPtr<ID3D11BlendState> m_blendOpaque, m_blendPremul;
    ComPtr<ID3D11DepthStencilState> m_dsWrite, m_dsReadOnly;

    // Offscreen model layer
    UINT m_samples = 1;
    int m_targetW = 0, m_targetH = 0;
    ComPtr<ID3D11Texture2D> m_colorTex;
    ComPtr<ID3D11RenderTargetView> m_colorRTV;
    ComPtr<ID3D11DepthStencilView> m_dsv;
    ComPtr<ID3D11Texture2D> m_resolveTex;
    ComPtr<ID3D11ShaderResourceView> m_layerSRV;

    // Scene
    std::unique_ptr<GpuModel> m_model;
    std::unique_ptr<GpuBackground> m_background;
    m3d::SceneConfig m_config;
    bool m_ready = false;
    bool m_dirty = true;
    bool m_animating = false;
    bool m_loading = false;
    std::string m_status = "idle";
    std::vector<uint32_t> m_blendOrder;

    // Interaction (degrees)
    int m_mouseX = 0, m_mouseY = 0;
    bool m_hasMouse = false;
    float m_targetYaw = 0.0f, m_targetPitch = 0.0f;
    float m_yaw = 0.0f, m_pitch = 0.0f;
    int m_bbWidth = 1, m_bbHeight = 1;

    // Worker thread
    std::thread m_worker;
    std::mutex m_mutex;
    std::condition_variable m_cv;
    bool m_stop = false;
    std::unique_ptr<LoadRequest> m_pending;
    std::unique_ptr<LoadResult> m_result;
    std::atomic<bool> m_hasResult{ false };   // m_result is set (cheap check for Poll)
    std::atomic<bool> m_cancel{ false };
    uint64_t m_generation = 0;           // render thread only
    std::atomic<uint64_t> m_latestGeneration{ 0 };
};

bool Model3D::Initialize(const RendererContext* ctx) {
    if (!ctx) return false;
    if (m_worker.joinable()) Shutdown();   // defensive: never run two workers
    m_ctx = ctx;
    m_device = ctx->device;
    m_context = ctx->context;
    if (!m_device || !m_context) return false;

    m_ready = false;
    m_dirty = true;
    m_loading = false;
    m_status = "idle";
    if (!CreatePipeline()) {
        m_status = "error: shaders missing (reinstall Graffiti)";
        // Still start the worker so a later Shutdown is uniform.
    }
    m_stop = false;
    m_worker = std::thread(&Model3D::WorkerMain, this);
    return true;
}

void Model3D::Shutdown() {
    {
        std::lock_guard<std::mutex> lock(m_mutex);
        m_stop = true;
        m_cancel = true;
        m_pending.reset();
    }
    m_cv.notify_all();
    if (m_worker.joinable()) m_worker.join();
    m_result.reset();
    m_hasResult = false;

    if (m_context) m_context->ClearState();
    m_model.reset();
    m_background.reset();
    ReleaseTargets();
    m_modelVS.Reset(); m_modelPS.Reset(); m_layout.Reset();
    m_fullscreenVS.Reset(); m_backgroundPS.Reset(); m_compositePS.Reset();
    m_cbFrame.Reset(); m_cbBackground.Reset();
    m_samplerWrap.Reset(); m_samplerClamp.Reset();
    m_rsCullBack.Reset(); m_rsCullFront.Reset(); m_rsCullNone.Reset();
    m_blendOpaque.Reset(); m_blendPremul.Reset();
    m_dsWrite.Reset(); m_dsReadOnly.Reset();
    m_context.Reset();
    m_device.Reset();
    m_ready = false;
    m_status = "idle";
}

bool Model3D::CreatePipeline() {
    const std::wstring dir = PluginDirectory();
    std::vector<char> vs, ps, fvs, bps, cps;
    if (!ReadBlob(dir + L"\\M3D_ModelVS.cso", vs) || !ReadBlob(dir + L"\\M3D_ModelPS.cso", ps) ||
        !ReadBlob(dir + L"\\M3D_FullscreenVS.cso", fvs) || !ReadBlob(dir + L"\\M3D_BackgroundPS.cso", bps) ||
        !ReadBlob(dir + L"\\M3D_CompositePS.cso", cps)) {
        return false;
    }
    if (FAILED(m_device->CreateVertexShader(vs.data(), vs.size(), nullptr, &m_modelVS)) ||
        FAILED(m_device->CreatePixelShader(ps.data(), ps.size(), nullptr, &m_modelPS)) ||
        FAILED(m_device->CreateVertexShader(fvs.data(), fvs.size(), nullptr, &m_fullscreenVS)) ||
        FAILED(m_device->CreatePixelShader(bps.data(), bps.size(), nullptr, &m_backgroundPS)) ||
        FAILED(m_device->CreatePixelShader(cps.data(), cps.size(), nullptr, &m_compositePS))) {
        return false;
    }

    const D3D11_INPUT_ELEMENT_DESC layout[] = {
        { "POSITION", 0, DXGI_FORMAT_R32G32B32_FLOAT,    0, offsetof(m3d::Vertex, pos), D3D11_INPUT_PER_VERTEX_DATA, 0 },
        { "NORMAL",   0, DXGI_FORMAT_R32G32B32_FLOAT,    0, offsetof(m3d::Vertex, nrm), D3D11_INPUT_PER_VERTEX_DATA, 0 },
        { "TANGENT",  0, DXGI_FORMAT_R32G32B32A32_FLOAT, 0, offsetof(m3d::Vertex, tan), D3D11_INPUT_PER_VERTEX_DATA, 0 },
        { "TEXCOORD", 0, DXGI_FORMAT_R32G32_FLOAT,       0, offsetof(m3d::Vertex, uv0), D3D11_INPUT_PER_VERTEX_DATA, 0 },
        { "TEXCOORD", 1, DXGI_FORMAT_R32G32_FLOAT,       0, offsetof(m3d::Vertex, uv1), D3D11_INPUT_PER_VERTEX_DATA, 0 },
        { "COLOR",    0, DXGI_FORMAT_R16G16B16A16_UNORM, 0, offsetof(m3d::Vertex, col), D3D11_INPUT_PER_VERTEX_DATA, 0 },
    };
    if (FAILED(m_device->CreateInputLayout(layout, static_cast<UINT>(std::size(layout)), vs.data(), vs.size(), &m_layout)))
        return false;

    D3D11_BUFFER_DESC cb = {};
    cb.Usage = D3D11_USAGE_DYNAMIC;
    cb.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    cb.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
    cb.ByteWidth = sizeof(CBFrameData);
    if (FAILED(m_device->CreateBuffer(&cb, nullptr, &m_cbFrame))) return false;
    cb.ByteWidth = sizeof(CBBackgroundData);
    if (FAILED(m_device->CreateBuffer(&cb, nullptr, &m_cbBackground))) return false;

    D3D11_SAMPLER_DESC sd = {};
    sd.Filter = D3D11_FILTER_ANISOTROPIC;
    sd.MaxAnisotropy = 8;
    sd.AddressU = sd.AddressV = sd.AddressW = D3D11_TEXTURE_ADDRESS_WRAP;
    sd.MaxLOD = D3D11_FLOAT32_MAX;
    if (FAILED(m_device->CreateSamplerState(&sd, &m_samplerWrap))) return false;
    sd.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
    sd.MaxAnisotropy = 1;
    sd.AddressU = sd.AddressV = sd.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    if (FAILED(m_device->CreateSamplerState(&sd, &m_samplerClamp))) return false;

    D3D11_RASTERIZER_DESC rd = {};
    rd.FillMode = D3D11_FILL_SOLID;
    rd.FrontCounterClockwise = TRUE;   // glTF: counter-clockwise front faces
    rd.DepthClipEnable = TRUE;
    rd.MultisampleEnable = TRUE;
    rd.CullMode = D3D11_CULL_BACK;
    if (FAILED(m_device->CreateRasterizerState(&rd, &m_rsCullBack))) return false;
    rd.CullMode = D3D11_CULL_FRONT;
    if (FAILED(m_device->CreateRasterizerState(&rd, &m_rsCullFront))) return false;
    rd.CullMode = D3D11_CULL_NONE;
    if (FAILED(m_device->CreateRasterizerState(&rd, &m_rsCullNone))) return false;

    D3D11_BLEND_DESC bd = {};
    bd.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
    if (FAILED(m_device->CreateBlendState(&bd, &m_blendOpaque))) return false;
    bd.RenderTarget[0].BlendEnable = TRUE;
    bd.RenderTarget[0].SrcBlend = D3D11_BLEND_ONE;
    bd.RenderTarget[0].DestBlend = D3D11_BLEND_INV_SRC_ALPHA;
    bd.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
    bd.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ONE;
    bd.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
    bd.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
    if (FAILED(m_device->CreateBlendState(&bd, &m_blendPremul))) return false;

    D3D11_DEPTH_STENCIL_DESC dd = {};
    dd.DepthEnable = TRUE;
    dd.DepthWriteMask = D3D11_DEPTH_WRITE_MASK_ALL;
    dd.DepthFunc = D3D11_COMPARISON_LESS_EQUAL;
    if (FAILED(m_device->CreateDepthStencilState(&dd, &m_dsWrite))) return false;
    dd.DepthWriteMask = D3D11_DEPTH_WRITE_MASK_ZERO;
    if (FAILED(m_device->CreateDepthStencilState(&dd, &m_dsReadOnly))) return false;

    // Pick the highest MSAA count (<= 4) supported for both colour and depth.
    m_samples = 1;
    for (UINT s : { 4u, 2u }) {
        UINT qc = 0, qd = 0;
        if (SUCCEEDED(m_device->CheckMultisampleQualityLevels(DXGI_FORMAT_R8G8B8A8_UNORM, s, &qc)) && qc > 0 &&
            SUCCEEDED(m_device->CheckMultisampleQualityLevels(DXGI_FORMAT_D32_FLOAT, s, &qd)) && qd > 0) {
            m_samples = s;
            break;
        }
    }
    return true;
}

void Model3D::ReleaseTargets() {
    m_colorTex.Reset();
    m_colorRTV.Reset();
    m_dsv.Reset();
    m_resolveTex.Reset();
    m_layerSRV.Reset();
    m_targetW = m_targetH = 0;
}

// Targets cover only the model's on-screen bounds (see Render), so they are
// sized to the needed region rounded up to 64 px. They are reused while big
// enough and not more than twice the needed area, so sliders that move or
// scale the model do not reallocate every frame.
bool Model3D::EnsureTargets(int width, int height) {
    auto roundUp = [](int v) { return (v + 63) & ~63; };
    width = std::clamp(roundUp(std::max(width, 16)), 16, 8192);
    height = std::clamp(roundUp(std::max(height, 16)), 16, 8192);
    if (m_colorRTV && width <= m_targetW && height <= m_targetH &&
        static_cast<int64_t>(m_targetW) * m_targetH <= 2 * static_cast<int64_t>(width) * height) {
        return true;
    }
    ReleaseTargets();

    D3D11_TEXTURE2D_DESC td = {};
    td.Width = static_cast<UINT>(width);
    td.Height = static_cast<UINT>(height);
    td.MipLevels = 1;
    td.ArraySize = 1;
    td.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    td.SampleDesc.Count = m_samples;
    td.Usage = D3D11_USAGE_DEFAULT;
    td.BindFlags = D3D11_BIND_RENDER_TARGET | (m_samples == 1 ? D3D11_BIND_SHADER_RESOURCE : 0);
    if (FAILED(m_device->CreateTexture2D(&td, nullptr, &m_colorTex)) ||
        FAILED(m_device->CreateRenderTargetView(m_colorTex.Get(), nullptr, &m_colorRTV))) {
        ReleaseTargets();
        return false;
    }

    D3D11_TEXTURE2D_DESC dd = td;
    dd.Format = DXGI_FORMAT_D32_FLOAT;
    dd.BindFlags = D3D11_BIND_DEPTH_STENCIL;
    ComPtr<ID3D11Texture2D> depth;
    if (FAILED(m_device->CreateTexture2D(&dd, nullptr, &depth)) ||
        FAILED(m_device->CreateDepthStencilView(depth.Get(), nullptr, &m_dsv))) {
        ReleaseTargets();
        return false;
    }

    if (m_samples > 1) {
        D3D11_TEXTURE2D_DESC rd = td;
        rd.SampleDesc.Count = 1;
        rd.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        if (FAILED(m_device->CreateTexture2D(&rd, nullptr, &m_resolveTex)) ||
            FAILED(m_device->CreateShaderResourceView(m_resolveTex.Get(), nullptr, &m_layerSRV))) {
            ReleaseTargets();
            return false;
        }
    } else if (FAILED(m_device->CreateShaderResourceView(m_colorTex.Get(), nullptr, &m_layerSRV))) {
        ReleaseTargets();
        return false;
    }
    m_targetW = width;
    m_targetH = height;
    return true;
}

// ---------------------------------------------------------------------------
// Worker thread
// ---------------------------------------------------------------------------
void Model3D::RequestLoad(const std::wstring& scenePath) {
    const uint64_t gen = ++m_generation;
    m_latestGeneration = gen;
    {
        std::lock_guard<std::mutex> lock(m_mutex);
        m_pending = std::make_unique<LoadRequest>();
        m_pending->generation = gen;
        m_pending->scenePath = scenePath;
        m_cancel = true;   // abort whatever is in flight; the worker resets it
    }
    m_cv.notify_all();
    m_loading = true;
    m_status = "loading";
}

void Model3D::WorkerMain() {
    const HRESULT com = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    for (;;) {
        LoadRequest req;
        {
            std::unique_lock<std::mutex> lock(m_mutex);
            m_cv.wait(lock, [this] { return m_stop || m_pending; });
            if (m_stop) break;
            req = *m_pending;
            m_pending.reset();
            m_cancel = false;
        }
        std::unique_ptr<LoadResult> result;
        try {
            result = DoLoad(req);
        } catch (...) {
            result = std::make_unique<LoadResult>();
            result->generation = req.generation;
            result->error = "unexpected error while loading the model";
        }
        std::lock_guard<std::mutex> lock(m_mutex);
        if (m_stop) break;
        if (result && req.generation == m_latestGeneration.load()) {
            m_result = std::move(result);
            m_hasResult.store(true, std::memory_order_release);
        }
    }
    if (SUCCEEDED(com)) CoUninitialize();
}

std::unique_ptr<LoadResult> Model3D::DoLoad(const LoadRequest& req) {
    auto result = std::make_unique<LoadResult>();
    result->generation = req.generation;

    std::string error;
    if (!m3d::LoadSceneConfig(req.scenePath, result->config, error)) {
        result->error = error;
        return result;
    }
    result->sceneOk = true;

    if (result->config.bgIsImage) {
        m3d::Image img;
        std::string bgErr;
        // srgb=true only affects mip averaging; the texture is sampled raw.
        if (m3d::DecodeImageFile(result->config.bgImagePath, 8192, true, true, img, bgErr)) {
            result->background = UploadBackground(img);
        }
        if (!result->background) result->warnings = "background image could not be loaded";
    }
    if (m_cancel) { result->error = "cancelled"; return result; }

    m3d::LoadLimits limits;
    m3d::Model model;
    if (!m3d::LoadGlb(result->config.modelPath, limits, &m_cancel, model, error)) {
        result->error = error;
        return result;
    }
    if (m_cancel) { result->error = "cancelled"; return result; }

    result->model = Upload(model, error);
    if (!result->model) result->error = error.empty() ? "GPU upload failed" : error;
    if (!model.warnings.empty()) {
        if (!result->warnings.empty()) result->warnings += "; ";
        result->warnings += model.warnings;
    }
    return result;
}

std::unique_ptr<GpuModel> Model3D::Upload(const m3d::Model& model, std::string& error) {
    auto gpu = std::make_unique<GpuModel>();

    D3D11_BUFFER_DESC bd = {};
    bd.Usage = D3D11_USAGE_IMMUTABLE;
    bd.BindFlags = D3D11_BIND_VERTEX_BUFFER;
    const uint64_t vbBytes = uint64_t(model.vertices.size()) * sizeof(m3d::Vertex);
    const uint64_t ibBytes = uint64_t(model.indices.size()) * sizeof(uint32_t);
    if (vbBytes == 0 || ibBytes == 0 || vbBytes > 0xFFFFFFF0ull || ibBytes > 0xFFFFFFF0ull) {
        error = "model is too large for the GPU";
        return nullptr;
    }
    bd.ByteWidth = static_cast<UINT>(vbBytes);
    D3D11_SUBRESOURCE_DATA init = {};
    init.pSysMem = model.vertices.data();
    if (FAILED(m_device->CreateBuffer(&bd, &init, &gpu->vb))) { error = "not enough video memory for the model"; return nullptr; }
    bd.BindFlags = D3D11_BIND_INDEX_BUFFER;
    bd.ByteWidth = static_cast<UINT>(ibBytes);
    init.pSysMem = model.indices.data();
    if (FAILED(m_device->CreateBuffer(&bd, &init, &gpu->ib))) { error = "not enough video memory for the model"; return nullptr; }

    gpu->textures.resize(model.images.size());
    for (size_t i = 0; i < model.images.size(); ++i) {
        if (m_cancel) { error = "cancelled"; return nullptr; }
        const m3d::Image& img = model.images[i];
        D3D11_TEXTURE2D_DESC td = {};
        td.Width = img.width;
        td.Height = img.height;
        td.MipLevels = img.mipCount;
        td.ArraySize = 1;
        td.Format = img.srgb ? DXGI_FORMAT_R8G8B8A8_UNORM_SRGB : DXGI_FORMAT_R8G8B8A8_UNORM;
        td.SampleDesc.Count = 1;
        td.Usage = D3D11_USAGE_IMMUTABLE;
        td.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        std::vector<D3D11_SUBRESOURCE_DATA> mips(img.mipCount);
        uint32_t w = img.width, h = img.height;
        for (uint32_t m = 0; m < img.mipCount; ++m) {
            mips[m].pSysMem = img.pixels.data() + img.mipOffsets[m];
            mips[m].SysMemPitch = w * 4;
            w = std::max(1u, w / 2);
            h = std::max(1u, h / 2);
        }
        ComPtr<ID3D11Texture2D> tex;
        if (SUCCEEDED(m_device->CreateTexture2D(&td, mips.data(), &tex))) {
            m_device->CreateShaderResourceView(tex.Get(), nullptr, &gpu->textures[i]);
        }
    }

    gpu->groups.reserve(model.groups.size());
    for (const m3d::DrawGroup& g : model.groups) {
        const m3d::Material& m = model.materials[g.material];
        GpuGroup gg;
        gg.indexStart = g.indexStart;
        gg.indexCount = g.indexCount;
        gg.alphaMode = m.alphaMode;
        gg.doubleSided = (m.flags & m3d::MF_DOUBLE_SIDED) != 0;
        gg.center = XMFLOAT3(g.center[0], g.center[1], g.center[2]);

        CBMaterialData cb = {};
        std::memcpy(cb.baseColor, m.baseColor, sizeof(cb.baseColor));
        cb.emissive[0] = m.emissive[0]; cb.emissive[1] = m.emissive[1]; cb.emissive[2] = m.emissive[2];
        cb.specular[0] = m.specularColor[0]; cb.specular[1] = m.specularColor[1];
        cb.specular[2] = m.specularColor[2]; cb.specular[3] = m.specularFactor;
        cb.pbr[0] = m.metallic; cb.pbr[1] = m.roughness; cb.pbr[2] = m.normalScale; cb.pbr[3] = m.occlusionStrength;
        cb.pbr2[0] = m.alphaCutoff; cb.pbr2[1] = m.clearcoat; cb.pbr2[2] = m.clearcoatRoughness; cb.pbr2[3] = m.transmission;
        cb.pbr3[0] = m.ior;
        uint32_t flags = m.flags;
        for (int s = 0; s < m3d::SLOT_COUNT; ++s) {
            const int t = m.texture[s];
            if (t >= 0 && static_cast<size_t>(t) < gpu->textures.size() && gpu->textures[t]) {
                gg.srv[s] = gpu->textures[t].Get();
            } else {
                // Texture failed to decode/upload: drop the flag so the shader
                // never samples an unbound slot.
                static const uint32_t slotFlag[m3d::SLOT_COUNT] = {
                    m3d::MF_BASE_TEX, m3d::MF_MR_TEX, m3d::MF_NORMAL_TEX, m3d::MF_OCCLUSION_TEX, m3d::MF_EMISSIVE_TEX };
                flags &= ~slotFlag[s];
            }
            cb.uv[s * 2][0] = m.uv[s][0]; cb.uv[s * 2][1] = m.uv[s][1]; cb.uv[s * 2][2] = m.uv[s][2];
            cb.uv[s * 2 + 1][0] = m.uv[s][3]; cb.uv[s * 2 + 1][1] = m.uv[s][4]; cb.uv[s * 2 + 1][2] = m.uv[s][5];
        }
        cb.flags[0] = flags;
        cb.flags[1] = m.alphaMode;
        cb.flags[2] = m.texCoordMask;

        D3D11_BUFFER_DESC cbd = {};
        cbd.Usage = D3D11_USAGE_IMMUTABLE;
        cbd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        cbd.ByteWidth = sizeof(CBMaterialData);
        D3D11_SUBRESOURCE_DATA cbi = {};
        cbi.pSysMem = &cb;
        if (FAILED(m_device->CreateBuffer(&cbd, &cbi, &gg.cb))) { error = "GPU buffer creation failed"; return nullptr; }
        gpu->groups.push_back(std::move(gg));
    }

    gpu->center = XMFLOAT3(0.5f * (model.boundsMin[0] + model.boundsMax[0]),
                           0.5f * (model.boundsMin[1] + model.boundsMax[1]),
                           0.5f * (model.boundsMin[2] + model.boundsMax[2]));
    const float dx = model.boundsMax[0] - model.boundsMin[0];
    const float dy = model.boundsMax[1] - model.boundsMin[1];
    const float dz = model.boundsMax[2] - model.boundsMin[2];
    gpu->radius = std::max(0.5f * std::sqrt(dx * dx + dy * dy + dz * dz), 1e-6f);
    gpu->boundsMin = XMFLOAT3(model.boundsMin[0], model.boundsMin[1], model.boundsMin[2]);
    gpu->boundsMax = XMFLOAT3(model.boundsMax[0], model.boundsMax[1], model.boundsMax[2]);
    return gpu;
}

std::unique_ptr<GpuBackground> Model3D::UploadBackground(const m3d::Image& img) {
    D3D11_TEXTURE2D_DESC td = {};
    td.Width = img.width;
    td.Height = img.height;
    td.MipLevels = img.mipCount;
    td.ArraySize = 1;
    td.Format = DXGI_FORMAT_R8G8B8A8_UNORM;   // raw texels, like a CSS background
    td.SampleDesc.Count = 1;
    td.Usage = D3D11_USAGE_IMMUTABLE;
    td.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    std::vector<D3D11_SUBRESOURCE_DATA> mips(img.mipCount);
    uint32_t w = img.width;
    for (uint32_t m = 0; m < img.mipCount; ++m) {
        mips[m].pSysMem = img.pixels.data() + img.mipOffsets[m];
        mips[m].SysMemPitch = w * 4;
        w = std::max(1u, w / 2);
    }
    ComPtr<ID3D11Texture2D> tex;
    auto bg = std::make_unique<GpuBackground>();
    if (FAILED(m_device->CreateTexture2D(&td, mips.data(), &tex)) ||
        FAILED(m_device->CreateShaderResourceView(tex.Get(), nullptr, &bg->srv))) {
        return nullptr;
    }
    bg->width = img.width;
    bg->height = img.height;
    return bg;
}

// Called by the core every loop iteration, also while drawing is paused, so a
// finished load is swapped in without waiting for the desktop to be visible.
// (Measured and rejected on an Intel iGPU: freeing the off-screen targets at
// rest saved little and memory grew when they were recreated, and
// IDXGIDevice3::Trim after a load released nothing.)
void Model3D::Poll() {
    if (m_hasResult.load(std::memory_order_acquire)) TakeResult();
}

void Model3D::TakeResult() {
    std::unique_ptr<LoadResult> r;
    {
        std::lock_guard<std::mutex> lock(m_mutex);
        r = std::move(m_result);
        m_hasResult.store(false, std::memory_order_relaxed);
    }
    if (!r || r->generation != m_generation) return;
    m_loading = false;
    if (r->error == "cancelled") return;

    if (r->sceneOk) {
        m_config = r->config;
        // Swap the background even when the model failed, so the user sees it.
        m_background = std::move(r->background);
    }
    if (r->model) {
        m_model = std::move(r->model);   // the previous model's GPU memory is freed here
        m_blendOrder.clear();
        m_status = r->warnings.empty() ? "ready" : "ready: " + r->warnings;
    } else {
        m_status = "error: " + (r->error.empty() ? std::string("unknown error") : r->error);
    }
    m_ready = true;
    m_dirty = true;
    UpdateTarget();
}

// ---------------------------------------------------------------------------
// Interaction
// ---------------------------------------------------------------------------
void Model3D::UpdateTarget() {
    if (!m_hasMouse) { m_targetYaw = m_targetPitch = 0.0f; return; }
    const float w = static_cast<float>(std::max(1, m_bbWidth));
    const float h = static_cast<float>(std::max(1, m_bbHeight));
    const float anchorX = (m_config.posX + 1.0f) * 0.5f * w;
    const float anchorY = (1.0f - m_config.posY) * 0.5f * h;
    const float dx = std::clamp((m_mouseX - anchorX) / (0.5f * w), -1.0f, 1.0f);
    const float dy = std::clamp((m_mouseY - anchorY) / (0.5f * h), -1.0f, 1.0f);
    const float sign = m_config.invert ? -1.0f : 1.0f;
    m_targetYaw = sign * dx * m_config.yawRange;
    m_targetPitch = sign * dy * m_config.pitchRange;
    if (std::fabs(m_targetYaw - m_yaw) > 0.005f || std::fabs(m_targetPitch - m_pitch) > 0.005f) m_animating = true;
}

void Model3D::OnMouseMove(int x, int y) {
    m_mouseX = x;
    m_mouseY = y;
    m_hasMouse = true;
    UpdateTarget();
}

void Model3D::Update(float dt) {
    if (!(dt > 0.0f)) return;
    dt = std::min(dt, 0.1f);
    const float k = 2.0f + (1.0f - m_config.smoothing) * 28.0f;
    const float t = 1.0f - std::exp(-k * dt);
    m_yaw += (m_targetYaw - m_yaw) * t;
    m_pitch += (m_targetPitch - m_pitch) * t;
    if (std::fabs(m_targetYaw - m_yaw) < 0.005f && std::fabs(m_targetPitch - m_pitch) < 0.005f) {
        m_yaw = m_targetYaw;
        m_pitch = m_targetPitch;
        if (m_animating) m_dirty = true;   // draw the settled pose once
        m_animating = false;
    } else {
        m_animating = true;
    }
}

void Model3D::OnSettingChanged(const char* key, float value) {
    if (m3d::ApplySceneSetting(m_config, key, value)) {
        m_dirty = true;
        UpdateTarget();
    }
}

void Model3D::OnWallpaperChanged(const WallpaperLayers* layers) {
    // The core replays the previous effect's image paths when switching
    // plugins; only a scene file is meaningful here.
    if (!layers || !EndsWithJson(layers->imagePathA)) return;
    const std::wstring path = m3d::Utf8ToWide(layers->imagePathA);
    if (path.empty()) return;
    RequestLoad(path);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
XMMATRIX Model3D::ModelMatrix(float aspect, float yawDeg, float pitchDeg) const {
    const float s = m_config.scale / (m_model ? m_model->radius : 1.0f);
    const XMFLOAT3 c = m_model ? m_model->center : XMFLOAT3(0, 0, 0);
    const float halfH = kCameraDistance * std::tan(XMConvertToRadians(kFovYDeg) * 0.5f);
    const float halfW = halfH * aspect;
    // Column form: T * Rcursor * Rbase * S * T(-center). Row-vector order below.
    return XMMatrixTranslation(-c.x, -c.y, -c.z) *
           XMMatrixScaling(s, s, s) *
           XMMatrixRotationZ(XMConvertToRadians(m_config.rotZ)) *
           XMMatrixRotationY(XMConvertToRadians(m_config.rotY)) *
           XMMatrixRotationX(XMConvertToRadians(m_config.rotX)) *
           XMMatrixRotationX(XMConvertToRadians(pitchDeg)) *
           XMMatrixRotationY(XMConvertToRadians(yawDeg)) *
           XMMatrixTranslation(m_config.posX * halfW, m_config.posY * halfH, 0.0f);
}

void Model3D::Render() {
    TakeResult();
    if (!m_ready || !m_ctx) return;
    ID3D11RenderTargetView* mainRTV = m_ctx->mainRenderTargetView;
    if (!mainRTV) return;

    // Back buffer size (tracks display/resolution changes).
    {
        ComPtr<ID3D11Resource> res;
        mainRTV->GetResource(&res);
        ComPtr<ID3D11Texture2D> bb;
        if (res && SUCCEEDED(res.As(&bb))) {
            D3D11_TEXTURE2D_DESC d = {};
            bb->GetDesc(&d);
            if (static_cast<int>(d.Width) != m_bbWidth || static_cast<int>(d.Height) != m_bbHeight) {
                m_bbWidth = static_cast<int>(std::max(1u, d.Width));
                m_bbHeight = static_cast<int>(std::max(1u, d.Height));
                UpdateTarget();
            }
        }
    }

    const float bg[4] = { m_config.bgColor[0], m_config.bgColor[1], m_config.bgColor[2], 1.0f };
    if (!m_modelVS) {   // shaders missing: show the background colour only
        m_context->ClearRenderTargetView(mainRTV, bg);
        m_dirty = false;
        return;
    }

    // Always native resolution. The core's resolution scale (0.5 on integrated
    // GPUs) budgets effects that draw every frame; this plugin draws only the
    // model's region and only while it moves, and a half-resolution model has
    // visibly soft edges and texture detail.
    // 3D mode's own resolution setting (native by default), independent of the
    // core's resolution scale.
    const int tw = std::clamp(static_cast<int>(std::lround(m_bbWidth * m_config.renderScale)), 1, 8192);
    const int th = std::clamp(static_cast<int>(std::lround(m_bbHeight * m_config.renderScale)), 1, 8192);

    const float aspect = static_cast<float>(m_bbWidth) / static_cast<float>(m_bbHeight);
    const XMMATRIX world = ModelMatrix(aspect);
    const XMMATRIX view = XMMatrixLookAtRH(XMVectorSet(0, 0, kCameraDistance, 1), XMVectorZero(), XMVectorSet(0, 1, 0, 0));
    const XMMATRIX proj = XMMatrixPerspectiveFovRH(XMConvertToRadians(kFovYDeg), aspect, kNear, kFar);
    const XMMATRIX worldView = world * view;

    // ---- Model region ----
    // Only the part of the screen the model can cover is rendered (an
    // off-centre projection keeps its pixels identical to a full-screen pass).
    // The region is the projected model box over every pose cursor follow can
    // reach (yaw/pitch sampled across their ranges, plus a small margin), so
    // its size stays fixed while the model turns and the targets are never
    // reallocated mid-motion. The current pose's box is always included too:
    // a convex box projects inside the hull of its corners, so the model can
    // never be clipped even if the sampling were to miss something.
    int rx0 = 0, ry0 = 0, rx1 = 0, ry1 = 0;
    if (m_model) {
        const XMMATRIX vp = view * proj;
        const XMFLOAT3 bmin = m_model->boundsMin, bmax = m_model->boundsMax;
        float mnx = FLT_MAX, mny = FLT_MAX, mxx = -FLT_MAX, mxy = -FLT_MAX;
        bool behind = false;
        auto addPose = [&](const XMMATRIX& w) {
            const XMMATRIX wvp = w * vp;
            for (int i = 0; i < 8 && !behind; ++i) {
                const XMVECTOR corner = XMVectorSet((i & 1) ? bmax.x : bmin.x, (i & 2) ? bmax.y : bmin.y, (i & 4) ? bmax.z : bmin.z, 1.0f);
                const XMVECTOR clip = XMVector4Transform(corner, wvp);
                const float cw = XMVectorGetW(clip);
                if (!(cw > 1e-4f)) { behind = true; break; }
                const float nx = XMVectorGetX(clip) / cw, ny = XMVectorGetY(clip) / cw;
                mnx = std::min(mnx, nx); mxx = std::max(mxx, nx);
                mny = std::min(mny, ny); mxy = std::max(mxy, ny);
            }
        };
        addPose(world);
        constexpr int kSteps = 4;   // 5 x 5 poses
        for (int iy = 0; iy <= kSteps; ++iy) {
            for (int ip = 0; ip <= kSteps; ++ip) {
                const float yaw = m_config.yawRange * (2.0f * iy / kSteps - 1.0f);
                const float pitch = m_config.pitchRange * (2.0f * ip / kSteps - 1.0f);
                addPose(ModelMatrix(aspect, yaw, pitch));
            }
        }
        if (behind) {
            mnx = mny = -1.0f; mxx = mxy = 1.0f;
        } else {
            // Between samples the corners follow short arcs that bulge past the
            // sampled box: under 1% of its size at the default ranges, ~4% at
            // the 90 deg maximum. The margin covers that; the current pose's box
            // above keeps even an under-estimate from clipping the model.
            const float mx = 0.04f * (mxx - mnx), my = 0.04f * (mxy - mny);
            mnx -= mx; mxx += mx; mny -= my; mxy += my;
        }
        constexpr int kPad = 2;   // transparent border so bilinear upsampling never reads stale texels
        auto px = [](float ndc, int size) { return (ndc * 0.5f + 0.5f) * static_cast<float>(size); };
        rx0 = std::clamp(static_cast<int>(std::floor(px(mnx, tw))) - kPad, 0, tw);
        rx1 = std::clamp(static_cast<int>(std::ceil(px(mxx, tw))) + kPad, 0, tw);
        ry0 = std::clamp(static_cast<int>(std::floor(px(-mxy, th))) - kPad, 0, th);
        ry1 = std::clamp(static_cast<int>(std::ceil(px(-mny, th))) + kPad, 0, th);
    }
    const int rw = rx1 - rx0, rh = ry1 - ry0;
    const bool drawModel = rw > 0 && rh > 0 && m_model && m_model->vb && m_model->ib;
    if (drawModel && !EnsureTargets(rw, rh)) {
        m_context->ClearRenderTargetView(mainRTV, bg);
        m_dirty = false;
        return;
    }
    // Maps the region's NDC box onto the full NDC square (row-vector form).
    XMMATRIX regionAdjust = XMMatrixIdentity();
    if (drawModel) {
        const float nx0 = 2.0f * rx0 / tw - 1.0f, nx1 = 2.0f * rx1 / tw - 1.0f;
        const float ny1 = 1.0f - 2.0f * ry0 / th, ny0 = 1.0f - 2.0f * ry1 / th;
        const float sx = 0.5f * (nx1 - nx0), sy = 0.5f * (ny1 - ny0);
        const float ox = 0.5f * (nx0 + nx1), oy = 0.5f * (ny0 + ny1);
        regionAdjust = XMMATRIX(1.0f / sx, 0, 0, 0,
                                0, 1.0f / sy, 0, 0,
                                0, 0, 1, 0,
                                -ox / sx, -oy / sy, 0, 1);
    }

    D3D11_MAPPED_SUBRESOURCE mapped = {};
    if (SUCCEEDED(m_context->Map(m_cbFrame.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
        CBFrameData* f = static_cast<CBFrameData*>(mapped.pData);
        // HLSL reads matrices column-major; transposing keeps mul(v, M) semantics.
        XMStoreFloat4x4(&f->world, XMMatrixTranspose(world));
        XMStoreFloat4x4(&f->viewProj, XMMatrixTranspose(view * proj * regionAdjust));
        XMStoreFloat4x4(&f->normalMatrix, XMMatrixInverse(nullptr, world));   // = transpose(inverse-transpose)
        f->cameraPos[0] = 0; f->cameraPos[1] = 0; f->cameraPos[2] = kCameraDistance; f->cameraPos[3] = 1;
        f->keyLightDir[0] = kKeyLightDir.x; f->keyLightDir[1] = kKeyLightDir.y; f->keyLightDir[2] = kKeyLightDir.z;
        f->keyLightDir[3] = m_config.keyLight * kKeyLightScale;
        f->keyLightColor[0] = f->keyLightColor[1] = f->keyLightColor[2] = 1.0f; f->keyLightColor[3] = 0.0f;
        f->params[0] = m_config.exposure; f->params[1] = m_config.environment; f->params[2] = 0; f->params[3] = 0;
        m_context->Unmap(m_cbFrame.Get(), 0);
    }

    // ---- Pass 1: model layer (premultiplied alpha), region only ----
    ID3D11ShaderResourceView* nullSrv[m3d::SLOT_COUNT] = {};
    if (drawModel) {
        const float clear[4] = { 0, 0, 0, 0 };
        m_context->OMSetRenderTargets(1, m_colorRTV.GetAddressOf(), m_dsv.Get());
        m_context->ClearRenderTargetView(m_colorRTV.Get(), clear);
        m_context->ClearDepthStencilView(m_dsv.Get(), D3D11_CLEAR_DEPTH, 1.0f, 0);
        D3D11_VIEWPORT vp = { 0.0f, 0.0f, static_cast<float>(rw), static_cast<float>(rh), 0.0f, 1.0f };
        m_context->RSSetViewports(1, &vp);

        const UINT stride = sizeof(m3d::Vertex), offset = 0;
        m_context->IASetInputLayout(m_layout.Get());
        m_context->IASetVertexBuffers(0, 1, m_model->vb.GetAddressOf(), &stride, &offset);
        m_context->IASetIndexBuffer(m_model->ib.Get(), DXGI_FORMAT_R32_UINT, 0);
        m_context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        m_context->VSSetShader(m_modelVS.Get(), nullptr, 0);
        m_context->PSSetShader(m_modelPS.Get(), nullptr, 0);
        m_context->VSSetConstantBuffers(0, 1, m_cbFrame.GetAddressOf());
        m_context->PSSetConstantBuffers(0, 1, m_cbFrame.GetAddressOf());
        m_context->PSSetSamplers(0, 1, m_samplerWrap.GetAddressOf());

        auto draw = [&](const GpuGroup& g) {
            m_context->PSSetConstantBuffers(1, 1, g.cb.GetAddressOf());
            m_context->PSSetShaderResources(0, m3d::SLOT_COUNT, g.srv);
            m_context->DrawIndexed(g.indexCount, g.indexStart, 0);
        };

        m_context->OMSetBlendState(m_blendOpaque.Get(), nullptr, 0xFFFFFFFF);
        m_context->OMSetDepthStencilState(m_dsWrite.Get(), 0);
        m_blendOrder.clear();
        for (uint32_t i = 0; i < m_model->groups.size(); ++i) {
            const GpuGroup& g = m_model->groups[i];
            if (g.alphaMode == m3d::ALPHA_BLEND) { m_blendOrder.push_back(i); continue; }
            m_context->RSSetState(g.doubleSided ? m_rsCullNone.Get() : m_rsCullBack.Get());
            draw(g);
        }

        if (!m_blendOrder.empty()) {
            // Back-to-front by view-space depth of each group's centre.
            std::vector<std::pair<float, uint32_t>> order;
            order.reserve(m_blendOrder.size());
            for (uint32_t i : m_blendOrder) {
                const XMVECTOR c = XMVector3TransformCoord(XMLoadFloat3(&m_model->groups[i].center), worldView);
                order.emplace_back(XMVectorGetZ(c), i);
            }
            std::sort(order.begin(), order.end(), [](const auto& a, const auto& b) { return a.first < b.first; });
            m_context->OMSetBlendState(m_blendPremul.Get(), nullptr, 0xFFFFFFFF);
            m_context->OMSetDepthStencilState(m_dsReadOnly.Get(), 0);
            for (const auto& o : order) {
                const GpuGroup& g = m_model->groups[o.second];
                if (g.doubleSided) {   // inner faces first, then outer faces
                    m_context->RSSetState(m_rsCullFront.Get());
                    draw(g);
                }
                m_context->RSSetState(m_rsCullBack.Get());
                draw(g);
            }
        }
        m_context->PSSetShaderResources(0, m3d::SLOT_COUNT, nullSrv);
    }

    if (drawModel && m_samples > 1) {
        m_context->ResolveSubresource(m_resolveTex.Get(), 0, m_colorTex.Get(), 0, DXGI_FORMAT_R8G8B8A8_UNORM);
    }

    // ---- Pass 2: background + composite into the swap chain ----
    m_context->OMSetRenderTargets(1, &mainRTV, nullptr);
    D3D11_VIEWPORT bvp = { 0.0f, 0.0f, static_cast<float>(m_bbWidth), static_cast<float>(m_bbHeight), 0.0f, 1.0f };
    m_context->RSSetViewports(1, &bvp);
    m_context->RSSetState(m_rsCullNone.Get());
    m_context->OMSetDepthStencilState(nullptr, 0);
    m_context->IASetInputLayout(nullptr);
    m_context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    m_context->VSSetShader(m_fullscreenVS.Get(), nullptr, 0);
    m_context->PSSetSamplers(0, 1, m_samplerClamp.GetAddressOf());

    if (m_config.bgIsImage && m_background && m_background->srv) {
        const float imgAspect = static_cast<float>(m_background->width) / static_cast<float>(std::max(1u, m_background->height));
        float sx = 1.0f, sy = 1.0f;
        if (imgAspect > aspect) sx = aspect / imgAspect; else sy = imgAspect / aspect;
        if (SUCCEEDED(m_context->Map(m_cbBackground.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
            CBBackgroundData* b = static_cast<CBBackgroundData*>(mapped.pData);
            b->uvScaleOffset[0] = sx; b->uvScaleOffset[1] = sy;
            b->uvScaleOffset[2] = (1.0f - sx) * 0.5f; b->uvScaleOffset[3] = (1.0f - sy) * 0.5f;
            m_context->Unmap(m_cbBackground.Get(), 0);
        }
        m_context->OMSetBlendState(m_blendOpaque.Get(), nullptr, 0xFFFFFFFF);
        m_context->PSSetShader(m_backgroundPS.Get(), nullptr, 0);
        m_context->PSSetConstantBuffers(0, 1, m_cbBackground.GetAddressOf());
        m_context->PSSetShaderResources(0, 1, m_background->srv.GetAddressOf());
        m_context->Draw(3, 0);
    } else {
        m_context->ClearRenderTargetView(mainRTV, bg);
    }

    if (drawModel) {
        // Region of the swap chain the model layer covers (back-buffer pixels).
        const float kx = static_cast<float>(m_bbWidth) / static_cast<float>(tw);
        const float ky = static_cast<float>(m_bbHeight) / static_cast<float>(th);
        D3D11_VIEWPORT cvp = { rx0 * kx, ry0 * ky, rw * kx, rh * ky, 0.0f, 1.0f };
        m_context->RSSetViewports(1, &cvp);
        if (SUCCEEDED(m_context->Map(m_cbBackground.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
            CBBackgroundData* b = static_cast<CBBackgroundData*>(mapped.pData);
            b->uvScaleOffset[0] = static_cast<float>(rw) / static_cast<float>(m_targetW);
            b->uvScaleOffset[1] = static_cast<float>(rh) / static_cast<float>(m_targetH);
            b->uvScaleOffset[2] = 0.0f;
            b->uvScaleOffset[3] = 0.0f;
            m_context->Unmap(m_cbBackground.Get(), 0);
        }
        m_context->OMSetBlendState(m_blendPremul.Get(), nullptr, 0xFFFFFFFF);
        m_context->PSSetShader(m_compositePS.Get(), nullptr, 0);
        m_context->PSSetConstantBuffers(0, 1, m_cbBackground.GetAddressOf());
        m_context->PSSetShaderResources(0, 1, m_layerSRV.GetAddressOf());
        m_context->Draw(3, 0);
    }

    // Leave the pipeline in its default state for the core and other plugins.
    m_context->ClearState();
    m_dirty = false;
}

Model3D* g_plugin = nullptr;

void P_Initialize(RendererContext* ctx) {
    if (!g_plugin) g_plugin = new (std::nothrow) Model3D();
    if (g_plugin) g_plugin->Initialize(ctx);
}
void P_Update(float dt) { if (g_plugin) g_plugin->Update(dt); }
void P_Render() { if (g_plugin) g_plugin->Render(); }
void P_Shutdown() {
    if (g_plugin) {
        g_plugin->Shutdown();
        delete g_plugin;
        g_plugin = nullptr;
    }
}
void P_OnMouseMove(int x, int y) { if (g_plugin) g_plugin->OnMouseMove(x, y); }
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

// Optional Graffiti plugin extensions (resolved with GetProcAddress by the core).
__declspec(dllexport) int GraffitiPlugin_WantsFrame() {
    return g_plugin && g_plugin->WantsFrame() ? 1 : 0;
}

// 3D mode's own frame-rate setting: 0 = follow the display (VSync).
__declspec(dllexport) int GraffitiPlugin_FpsCap() {
    return g_plugin ? g_plugin->FpsCap() : 0;
}

__declspec(dllexport) void GraffitiPlugin_Poll() {
    if (g_plugin) g_plugin->Poll();
}

__declspec(dllexport) int GraffitiPlugin_IsContentReady() {
    return g_plugin && g_plugin->IsContentReady() ? 1 : 0;
}

__declspec(dllexport) int GraffitiPlugin_GetStatus(char* buffer, int capacity) {
    if (!buffer || capacity <= 0) return 0;
    const std::string status = g_plugin ? g_plugin->Status() : std::string("idle");
    const int n = static_cast<int>(std::min<size_t>(status.size(), static_cast<size_t>(capacity - 1)));
    // Status text can include names read from the model file; keep it to
    // printable ASCII so it is always valid UTF-8 for the JSON status reply.
    for (int i = 0; i < n; ++i) {
        const unsigned char c = static_cast<unsigned char>(status[static_cast<size_t>(i)]);
        buffer[i] = (c >= 0x20 && c < 0x7F) ? static_cast<char>(c) : '?';
    }
    buffer[n] = '\0';
    return n;
}

} // extern "C"
