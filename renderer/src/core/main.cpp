#define NOMINMAX
#include <windows.h>
#pragma comment(lib, "winmm.lib")  // For timeBeginPeriod / timeEndPeriod
#include <d3d11.h>
#include <dxgi1_2.h>
#include <dxgi1_4.h>
#include <iostream>
#include <chrono>
#include <cstdint>
#include <algorithm>
#include <string>
#include <vector>
#include <psapi.h>
#include <pdh.h>
#include "PluginLoader.h"
#include "../power/PowerManager.h"
#include "../quality/QualityManager.h"
#include "../ipc/IPCServer.h"
#include <wtsapi32.h>
#pragma comment(lib, "Wtsapi32.lib")
#pragma comment(lib, "PowrProf.lib")
#pragma comment(lib, "Psapi.lib")
#pragma comment(lib, "Pdh.lib")

// Global variables for D3D
ID3D11Device*            g_pd3dDevice           = nullptr;
ID3D11DeviceContext*     g_pd3dDeviceContext     = nullptr;
IDXGISwapChain1*         g_pSwapChain           = nullptr;
ID3D11RenderTargetView*  g_mainRenderTargetView  = nullptr;

HWND g_hwnd    = nullptr;
HWND g_workerw = nullptr;
HWND g_iconsParent = nullptr;
HWND g_defView = nullptr;

// Flag: true once the active plugin has loaded its wallpaper texture.
// Prevents showing the renderer window (opaque black) before content is ready.
static bool g_hasWallpaperLoaded = false;
static bool g_needsRepaint = false;

PluginLoader g_pluginLoader;
RendererContext g_pluginContext = {};

static std::string g_lastLayerA = "";
static std::string g_lastLayerB = "";

// The user's desktop wallpaper path before Graffiti overwrites the registry.
// Captured once on the first apply_wallpaper so we can restore it on exit or remove_effect.
static std::string g_originalWallpaper = "";

// A Model3D scene file travels through apply_wallpaper as layerA. It is not an
// image: never write it to the Windows wallpaper registry value and never
// replay it into an image effect.
static bool IsSceneFile(const std::string& path) {
    return path.size() > 5 && _stricmp(path.c_str() + path.size() - 5, ".json") == 0;
}

// Timer state
auto     g_lastFrameTime = std::chrono::high_resolution_clock::now();
uint64_t g_frameCount    = 0;
static auto s_fpsWindowStart = std::chrono::steady_clock::now();
static int s_framesInWindow = 0;
static float s_measuredFps = 0.0f;

// ---------------------------------------------------------------
// Console
// ---------------------------------------------------------------
void InitConsole() {
    char appData[MAX_PATH];
    if (GetEnvironmentVariableA("APPDATA", appData, MAX_PATH) > 0) {
        std::string logPath = std::string(appData) + "\\Graffiti\\renderer.log";
        FILE* dummy;
        freopen_s(&dummy, logPath.c_str(), "w", stdout);
        freopen_s(&dummy, logPath.c_str(), "w", stderr);
        std::cout << "[Core] Log file initialized.\n";
    }
}

// ---------------------------------------------------------------
// WorkerW helpers
// ---------------------------------------------------------------
struct WorkerWSearch {
    HWND result = nullptr;
};

BOOL CALLBACK EnumWindowsProc(HWND hwnd, LPARAM lParam) {
    char className[256] = {};
    GetClassNameA(hwnd, className, sizeof(className));
    if (strcmp(className, "Progman") != 0 && strcmp(className, "WorkerW") != 0) return TRUE;
    // Is there a SHELLDLL_DefView child of this window?
    HWND defView = FindWindowEx(hwnd, nullptr, "SHELLDLL_DefView", nullptr);
    if (defView != nullptr) {
        std::cout << "Found SHELLDLL_DefView inside HWND: 0x" << std::hex << reinterpret_cast<uintptr_t>(hwnd) << std::dec << "\n";
        g_iconsParent = hwnd;
        g_defView = defView;
        WorkerWSearch* search = reinterpret_cast<WorkerWSearch*>(lParam);
        // The WorkerW we want is the NEXT sibling after hwnd, not a child.
        search->result = FindWindowEx(nullptr, hwnd, "WorkerW", nullptr);
        std::cout << "Next WorkerW sibling: 0x" << std::hex << reinterpret_cast<uintptr_t>(search->result) << std::dec << "\n";
        return FALSE; // Stop enumeration
    }
    return TRUE;
}

HWND GetWorkerW() {
    HWND progman = FindWindow("Progman", nullptr);
    if (!progman) {
        std::cout << "Progman not found!\n";
        return nullptr;
    }
    // Send the undocumented 0x052C message to Progman to spawn a WorkerW
    SendMessageTimeout(progman, 0x052C, 0, 0, SMTO_NORMAL, 1000, nullptr);
    
    // Windows 11 additional fallback messages
    SendMessageTimeout(progman, 0x052C, 0x0000000D, 0, SMTO_NORMAL, 1000, nullptr);
    SendMessageTimeout(progman, 0x052C, 0x0000000D, 1, SMTO_NORMAL, 1000, nullptr);

    WorkerWSearch search;
    EnumWindows(EnumWindowsProc, reinterpret_cast<LPARAM>(&search));
    
    // Fallback: If we couldn't find the sibling WorkerW, just use Progman.
    // Progman draws the wallpaper. Attaching to it guarantees we render on top of the wallpaper but behind the icons.
    if (!search.result) {
        std::cout << "Standard WorkerW sibling not found. Using Progman as fallback.\n";
        search.result = progman;
    }

    return search.result;
}

// ---------------------------------------------------------------
// D3D helpers
// ---------------------------------------------------------------
void CreateRenderTarget() {
    ID3D11Texture2D* pBackBuffer = nullptr;
    HRESULT hr = g_pSwapChain->GetBuffer(0, __uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&pBackBuffer));
    if (SUCCEEDED(hr) && pBackBuffer) {
        g_pd3dDevice->CreateRenderTargetView(pBackBuffer, nullptr, &g_mainRenderTargetView);
        pBackBuffer->Release();
    }
    // Update the global plugin context so plugins see the new RTV (especially after resize)
    g_pluginContext.mainRenderTargetView = g_mainRenderTargetView;
}

void CleanupRenderTarget() {
    if (g_mainRenderTargetView) {
        g_mainRenderTargetView->Release();
        g_mainRenderTargetView = nullptr;
    }
}
#include <fstream>
std::string ReadPreferredGPU() {
    char appData[MAX_PATH];
    if (GetEnvironmentVariableA("APPDATA", appData, MAX_PATH) > 0) {
        std::string path = std::string(appData) + "\\Graffiti\\renderer.cfg";
        std::ifstream file(path);
        if (file.is_open()) {
            std::string line;
            while (std::getline(file, line)) {
                if (line.rfind("preferredGPU=", 0) == 0) {
                    return line.substr(13);
                }
            }
        }
    }
    return "";
}

bool InitD3D(HWND hwnd, int width, int height) {
    // ---- Feature levels ----
    D3D_FEATURE_LEVEL featureLevels[] = {
        D3D_FEATURE_LEVEL_11_1,
        D3D_FEATURE_LEVEL_11_0,
        D3D_FEATURE_LEVEL_10_1,
        D3D_FEATURE_LEVEL_10_0
    };
    D3D_FEATURE_LEVEL featureLevel;

    UINT createDeviceFlags = 0;
#ifdef _DEBUG
    createDeviceFlags |= D3D11_CREATE_DEVICE_DEBUG;
#endif

    std::string preferredGPU = ReadPreferredGPU();
    IDXGIAdapter1* selectedAdapter = nullptr;

    IDXGIFactory1* pFactory = nullptr;
    if (SUCCEEDED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), (void**)&pFactory))) {
        IDXGIAdapter1* pAdapter = nullptr;
        for (UINT i = 0; pFactory->EnumAdapters1(i, &pAdapter) != DXGI_ERROR_NOT_FOUND; ++i) {
            DXGI_ADAPTER_DESC1 desc;
            pAdapter->GetDesc1(&desc);
            char adapterName[128] = {};
            WideCharToMultiByte(CP_UTF8, 0, desc.Description, -1, adapterName, sizeof(adapterName), nullptr, nullptr);
            if (preferredGPU == adapterName) {
                selectedAdapter = pAdapter;
                break; // Keep reference
            }
            pAdapter->Release();
        }
        pFactory->Release();
    }

    D3D_DRIVER_TYPE driverType = selectedAdapter ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_HARDWARE;

    // VIDEO_SUPPORT lets the live wallpaper decode video on this device in
    // hardware. A driver that rejects it still gets a device without it
    // (video then decodes in software).
    HRESULT hr = D3D11CreateDevice(
        selectedAdapter,
        driverType,
        nullptr,
        createDeviceFlags | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
        featureLevels, ARRAYSIZE(featureLevels),
        D3D11_SDK_VERSION,
        &g_pd3dDevice,
        &featureLevel,
        &g_pd3dDeviceContext
    );
    if (FAILED(hr)) {
        hr = D3D11CreateDevice(selectedAdapter, driverType, nullptr, createDeviceFlags,
                               featureLevels, ARRAYSIZE(featureLevels), D3D11_SDK_VERSION,
                               &g_pd3dDevice, &featureLevel, &g_pd3dDeviceContext);
    }
    
    if (selectedAdapter) {
        selectedAdapter->Release();
    }

    if (FAILED(hr)) {
        std::cout << "D3D11CreateDevice failed (HRESULT 0x" << std::hex << hr << std::dec << ")\n";
        return false;
    }

    std::cout << "D3D11 Device created. Feature Level: 0x"
              << std::hex << featureLevel << std::dec << "\n";

    // ---- Enumerate adapter for VRAM / name ----
    IDXGIDevice* dxgiDevice = nullptr;
    hr = g_pd3dDevice->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&dxgiDevice));
    if (FAILED(hr)) { std::cout << "QueryInterface IDXGIDevice failed\n"; return false; }

    IDXGIAdapter* dxgiAdapterBase = nullptr;
    hr = dxgiDevice->GetAdapter(&dxgiAdapterBase);
    dxgiDevice->Release();
    if (FAILED(hr)) { std::cout << "GetAdapter failed\n"; return false; }

    IDXGIAdapter1* dxgiAdapter = nullptr;
    hr = dxgiAdapterBase->QueryInterface(__uuidof(IDXGIAdapter1), reinterpret_cast<void**>(&dxgiAdapter));
    if (SUCCEEDED(hr) && dxgiAdapter) {
        DXGI_ADAPTER_DESC1 desc = {};
        if (SUCCEEDED(dxgiAdapter->GetDesc1(&desc))) {
            // Dedicated VRAM — SIZE_T, cast to uint64_t to avoid overflow on large cards.
            uint64_t vramMB = static_cast<uint64_t>(desc.DedicatedVideoMemory) / (1024ULL * 1024ULL);
            // Print adapter name as narrow string via WideCharToMultiByte.
            char adapterName[128] = {};
            WideCharToMultiByte(CP_UTF8, 0, desc.Description, -1, adapterName, sizeof(adapterName), nullptr, nullptr);
            std::cout << "Adapter: " << adapterName << "\n";
            std::cout << "Dedicated VRAM: " << vramMB << " MB\n";
            QualityManager::Initialize(vramMB, adapterName);
        }
        dxgiAdapter->Release();
    }

    // ---- Get the IDXGIFactory2 to create the swap chain ----
    IDXGIFactory2* dxgiFactory = nullptr;
    hr = dxgiAdapterBase->GetParent(__uuidof(IDXGIFactory2), reinterpret_cast<void**>(&dxgiFactory));
    dxgiAdapterBase->Release();
    if (FAILED(hr)) { std::cout << "GetParent IDXGIFactory2 failed\n"; return false; }

    DXGI_SWAP_CHAIN_DESC1 sd = {};
    sd.Width              = static_cast<UINT>(width);
    sd.Height             = static_cast<UINT>(height);
    sd.Format             = DXGI_FORMAT_B8G8R8A8_UNORM;
    sd.Stereo             = FALSE;
    sd.SampleDesc.Count   = 1;
    sd.SampleDesc.Quality = 0;
    sd.BufferUsage        = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    sd.BufferCount        = 2;
    sd.Scaling            = DXGI_SCALING_STRETCH;
    // A paused wallpaper still needs its last frame when other windows are
    // minimized or hidden. Preserve it rather than discarding the surface.
    sd.SwapEffect         = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
    sd.AlphaMode          = DXGI_ALPHA_MODE_UNSPECIFIED;

    hr = dxgiFactory->CreateSwapChainForHwnd(g_pd3dDevice, hwnd, &sd, nullptr, nullptr, &g_pSwapChain);

    dxgiFactory->MakeWindowAssociation(hwnd, DXGI_MWA_NO_ALT_ENTER);
    dxgiFactory->Release();

    if (FAILED(hr)) {
        std::cout << "CreateSwapChainForHwnd failed (HRESULT 0x" << std::hex << hr << std::dec << ")\n";
        return false;
    }

    CreateRenderTarget();
    return true;
}

void CleanupDeviceD3D() {
    CleanupRenderTarget();
    if (g_pSwapChain)        { g_pSwapChain->Release();        g_pSwapChain        = nullptr; }
    if (g_pd3dDeviceContext) { g_pd3dDeviceContext->Release(); g_pd3dDeviceContext = nullptr; }
    if (g_pd3dDevice)        { g_pd3dDevice->Release();        g_pd3dDevice        = nullptr; }
}

void ResetGPUState() {
    if (!g_pd3dDeviceContext) return;
    
    // Unbind Render Targets
    ID3D11RenderTargetView* nullRTV[1] = {nullptr};
    g_pd3dDeviceContext->OMSetRenderTargets(1, nullRTV, nullptr);
    
    // Unbind Shader Resources
    ID3D11ShaderResourceView* nullSRVs[8] = {nullptr};
    g_pd3dDeviceContext->PSSetShaderResources(0, 8, nullSRVs);
    g_pd3dDeviceContext->VSSetShaderResources(0, 8, nullSRVs);
    
    // Unbind Constant Buffers
    ID3D11Buffer* nullCBs[8] = {nullptr};
    g_pd3dDeviceContext->PSSetConstantBuffers(0, 8, nullCBs);
    g_pd3dDeviceContext->VSSetConstantBuffers(0, 8, nullCBs);
    
    // Unbind Samplers
    ID3D11SamplerState* nullSamps[8] = {nullptr};
    g_pd3dDeviceContext->PSSetSamplers(0, 8, nullSamps);
    
    // Reset Blend State to opaque (null is default opaque)
    g_pd3dDeviceContext->OMSetBlendState(nullptr, nullptr, 0xffffffff);
}

// ---------------------------------------------------------------
// Render
// ---------------------------------------------------------------
bool EnsureDesktopAttachment() {
    if (!IsWindow(g_iconsParent) || !IsWindow(g_defView)) {
        g_iconsParent = nullptr;
        g_defView = nullptr;
        WorkerWSearch search;
        EnumWindows(EnumWindowsProc, reinterpret_cast<LPARAM>(&search));
    }
    if (!g_iconsParent || !g_defView) return false;

    if (GetParent(g_hwnd) != g_iconsParent) {
        LONG style = GetWindowLongA(g_hwnd, GWL_STYLE);
        SetWindowLongA(g_hwnd, GWL_STYLE, (style & ~WS_POPUP) | WS_CHILD);
        SetParent(g_hwnd, g_iconsParent);
        if (GetParent(g_hwnd) != g_iconsParent) return false;
        g_needsRepaint = true;
    }
    if (GetWindow(g_hwnd, GW_HWNDPREV) != g_defView) {
        SetWindowPos(g_hwnd, g_defView, 0, 0, 0, 0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
    return true;
}

void Render(int fpsCap, bool advanceSimulation = true) {
    if (!g_mainRenderTargetView) return;

    auto now = std::chrono::high_resolution_clock::now();
    std::chrono::duration<float> frameTime = now - g_lastFrameTime;
    float deltaTime = frameTime.count();
    
    IEffectPlugin* plugin = g_pluginLoader.GetActivePlugin();

    // Prevent physics explosion and mouse streak when resuming from a long pause (e.g., fullscreen occluded)
    if (deltaTime > 0.1f) {
        deltaTime = 1.0f / 60.0f; // cap to 1 frame 60fps
        if (plugin && plugin->OnMouseMove) {
            POINT pt;
            if (GetCursorPos(&pt) && ScreenToClient(g_hwnd, &pt)) {
                // Call twice to reset the delta inside the plugin (prevMouse = currentMouse = pt)
                plugin->OnMouseMove(pt.x, pt.y);
                plugin->OnMouseMove(pt.x, pt.y);
            }
        }
    }

    g_lastFrameTime = now;

    g_frameCount++;

    if (!plugin) {
        if (IsWindowVisible(g_hwnd)) {
            ShowWindow(g_hwnd, SW_HIDE);
        }
        Sleep(16); // Sleep to prevent 100% CPU core usage when no effect is running
        return; // Don't render anything if no plugin is active
    }
    if (!g_hasWallpaperLoaded || !EnsureDesktopAttachment()) return;

    // Bind the render target (required before clear / present have any effect).
    g_pd3dDeviceContext->OMSetRenderTargets(1, &g_mainRenderTargetView, nullptr);

    if (advanceSimulation && plugin->Update) plugin->Update(deltaTime);
    if (plugin->Render) plugin->Render();

    // A plugin that is still loading asynchronously must not present an empty
    // frame: the previous image (or the hidden window) stays as it is.
    if (!g_pluginLoader.ActiveContentReady()) return;

    // When a software FPS cap is active, ShouldRenderFrame() already controls
    // timing. Using Present(1) here would add a SECOND ~16.67ms VBlank wait
    // on top of the software timer, halving the effective FPS (60→30, 30→20).
    // So: use Present(0) for capped modes, Present(1) only for uncapped (where
    // VSync is the sole limiter and naturally caps to monitor refresh rate).
    UINT syncInterval = (fpsCap > 0) ? 0 : 1;
    g_pSwapChain->Present(syncInterval, 0);
    if (!IsWindowVisible(g_hwnd)) ShowWindow(g_hwnd, SW_SHOWNOACTIVATE);
}

// ---------------------------------------------------------------
// Window procedure
// ---------------------------------------------------------------
LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
    case WM_NCHITTEST:
        return HTTRANSPARENT;
    case WM_PAINT: {
        PAINTSTRUCT paint;
        BeginPaint(hwnd, &paint);
        EndPaint(hwnd, &paint);
        g_needsRepaint = true;
        return 0;
    }
    case WM_DISPLAYCHANGE:
    case WM_SETTINGCHANGE:
        g_needsRepaint = true;
        break;
    case WM_TIMER:
        if (wParam == 2) {
            PowerManager::Update();
            if (g_hasWallpaperLoaded) EnsureDesktopAttachment();
        }
        return 0;

    case WM_SIZE:
        // Guard both device AND swap chain (resize can arrive before InitD3D completes).
        if (g_pd3dDevice && g_pSwapChain && wParam != SIZE_MINIMIZED && LOWORD(lParam) > 0 && HIWORD(lParam) > 0) {
            // Unbind RTV from context before ResizeBuffers — outstanding refs cause failure
            g_pd3dDeviceContext->OMSetRenderTargets(0, nullptr, nullptr);
            CleanupRenderTarget();
            g_pSwapChain->ResizeBuffers(
                0,
                static_cast<UINT>(LOWORD(lParam)),
                static_cast<UINT>(HIWORD(lParam)),
                DXGI_FORMAT_UNKNOWN,
                0);
            CreateRenderTarget();
        }
        return 0;

    case WM_WTSSESSION_CHANGE:
        if (wParam == WTS_SESSION_LOCK) {
            std::cout << "[PowerManager] Session Locked - Suspending\n";
            PowerManager::SetSessionLocked(true);
        } else if (wParam == WTS_SESSION_UNLOCK) {
            std::cout << "[PowerManager] Session Unlocked - Resuming\n";
            PowerManager::SetSessionLocked(false);
        }
        return 0;

    case WM_POWERBROADCAST:
        if (wParam == PBT_APMRESUMEAUTOMATIC || wParam == PBT_APMRESUMESUSPEND) {
            std::cout << "[Core] System resumed from sleep. Re-attaching to WorkerW...\n";
            // Give Windows a moment to rebuild the desktop hierarchy after wakeup
            Sleep(1500);
            HWND newWorkerW = GetWorkerW();
            if (newWorkerW && g_iconsParent) {
                g_workerw = newWorkerW;
                SetParent(g_hwnd, g_iconsParent);
                if (g_defView) {
                    SetWindowPos(g_hwnd, g_defView, 0, 0, 0, 0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
                }
                std::cout << "[Core] Re-parented to icons container: 0x" << std::hex
                          << reinterpret_cast<uintptr_t>(g_iconsParent) << std::dec << "\n";
                // Force a resize/repaint to ensure DXGI surface is valid again
                RECT rc;
                GetClientRect(g_hwnd, &rc);
                PostMessage(g_hwnd, WM_SIZE, SIZE_RESTORED,
                    MAKELPARAM(rc.right - rc.left, rc.bottom - rc.top));
            } else {
                std::cout << "[Core] WARNING: Could not re-find WorkerW after resume!\n";
            }
        }
        return 0;

    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProc(hwnd, msg, wParam, lParam);
}

void ComputeProcessingResolution(int screenWidth, int screenHeight, float scale, int& outWidth, int& outHeight) {
    int sourceResWidth = 3840;
    int sourceResHeight = 2160;
    outWidth = std::min({ 2560, screenWidth, sourceResWidth });
    outHeight = std::min({ 1440, screenHeight, sourceResHeight });
    outWidth = static_cast<int>(outWidth * scale);
    outHeight = static_cast<int>(outHeight * scale);
}

void ApplyResolutionScale(float scale) {
    QualityManager::SetResolutionScale(scale);

    int processingWidth, processingHeight;
    ComputeProcessingResolution(g_pluginContext.screenWidth, g_pluginContext.screenHeight, scale, processingWidth, processingHeight);

    if (processingWidth == g_pluginContext.processingWidth && processingHeight == g_pluginContext.processingHeight) return;

    g_pluginContext.processingWidth = processingWidth;
    g_pluginContext.processingHeight = processingHeight;

    std::cout << "[Quality] Resolution scale changed to " << scale
              << " -> " << processingWidth << "x" << processingHeight << "\n";

    IEffectPlugin* activePlugin = g_pluginLoader.GetActivePlugin();
    if (activePlugin) {
        if (activePlugin->Shutdown) activePlugin->Shutdown();
        ResetGPUState();
        if (activePlugin->Initialize) activePlugin->Initialize(&g_pluginContext);
        if (activePlugin->OnWallpaperChanged && !g_lastLayerA.empty()) {
            WallpaperLayers layers = { g_lastLayerA.c_str(), g_lastLayerB.c_str() };
            activePlugin->OnWallpaperChanged(&layers);
        }
    }
}

static ULONGLONG FileTimeToUInt64(const FILETIME& value) {
    ULARGE_INTEGER result;
    result.LowPart = value.dwLowDateTime;
    result.HighPart = value.dwHighDateTime;
    return result.QuadPart;
}

float ReadProcessCpuPercent() {
    FILETIME creation{}, exitTime{}, kernelTime{}, userTime{};
    FILETIME idleTime{}, systemKernelTime{}, systemUserTime{};
    if (!GetProcessTimes(GetCurrentProcess(), &creation, &exitTime, &kernelTime, &userTime) ||
        !GetSystemTimes(&idleTime, &systemKernelTime, &systemUserTime)) {
        return 0.0f;
    }

    const ULONGLONG processTime = FileTimeToUInt64(kernelTime) + FileTimeToUInt64(userTime);
    const ULONGLONG systemTime = FileTimeToUInt64(systemKernelTime) + FileTimeToUInt64(systemUserTime);
    static ULONGLONG previousProcessTime = 0;
    static ULONGLONG previousSystemTime = 0;
    if (previousSystemTime == 0 || systemTime <= previousSystemTime || processTime < previousProcessTime) {
        previousProcessTime = processTime;
        previousSystemTime = systemTime;
        return 0.0f;
    }

    const ULONGLONG processDelta = processTime - previousProcessTime;
    const ULONGLONG systemDelta = systemTime - previousSystemTime;
    previousProcessTime = processTime;
    previousSystemTime = systemTime;
    if (systemDelta == 0) return 0.0f;
    return std::clamp(static_cast<float>(processDelta) / static_cast<float>(systemDelta) * 100.0f, 0.0f, 100.0f);
}

float ReadProcessRamPercent() {
    MEMORYSTATUSEX memory{};
    memory.dwLength = sizeof(memory);
    PROCESS_MEMORY_COUNTERS_EX process{};
    if (!GlobalMemoryStatusEx(&memory) ||
        !GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&process), sizeof(process)) ||
        memory.ullTotalPhys == 0) {
        return 0.0f;
    }

    return std::clamp(
        static_cast<float>(process.WorkingSetSize) / static_cast<float>(memory.ullTotalPhys) * 100.0f,
        0.0f,
        100.0f);
}

bool ReadProcessGpuEnginePercent(float& percent) {
    static PDH_HQUERY query = nullptr;
    static PDH_HCOUNTER counter = nullptr;
    static bool initialized = false;
    static bool available = true;

    if (!initialized) {
        initialized = true;
        if (PdhOpenQueryW(nullptr, 0, &query) != ERROR_SUCCESS ||
            PdhAddEnglishCounterW(query, L"\\GPU Engine(*)\\Utilization Percentage", 0, &counter) != ERROR_SUCCESS ||
            PdhCollectQueryData(query) != ERROR_SUCCESS) {
            available = false;
        }
        // The first collection seeds PDH's rate counter.
        return false;
    }

    if (!available || !query || !counter || PdhCollectQueryData(query) != ERROR_SUCCESS) {
        return false;
    }

    DWORD bufferSize = 0;
    DWORD itemCount = 0;
    PDH_STATUS status = PdhGetFormattedCounterArrayW(
        counter, PDH_FMT_DOUBLE, &bufferSize, &itemCount, nullptr);
    // Some Windows SDK versions do not expose the PDH "more data" alias even
    // though the API still reports the required buffer size. Treat a nonzero
    // size as the portable indication that the second query can proceed.
    if (status == ERROR_SUCCESS || bufferSize == 0) return false;

    std::vector<BYTE> buffer(bufferSize);
    auto* items = reinterpret_cast<PDH_FMT_COUNTERVALUE_ITEM_W*>(buffer.data());
    status = PdhGetFormattedCounterArrayW(
        counter, PDH_FMT_DOUBLE, &bufferSize, &itemCount, items);
    if (status != ERROR_SUCCESS) return false;

    const std::wstring processPattern = L"pid_" + std::to_wstring(GetCurrentProcessId()) + L"_";
    double total = 0.0;
    bool found = false;
    for (DWORD index = 0; index < itemCount; ++index) {
        if (!items[index].szName || std::wstring(items[index].szName).find(processPattern) == std::wstring::npos) {
            continue;
        }
        total += std::max(0.0, items[index].FmtValue.doubleValue);
        found = true;
    }

    if (!found) return false;
    percent = std::clamp(static_cast<float>(total), 0.0f, 100.0f);
    return true;
}

void ReadGpuMemoryUsage(float& percent, float& megabytes) {
    percent = 0.0f;
    megabytes = 0.0f;
    const bool hasProcessGpuUsage = ReadProcessGpuEnginePercent(percent);

    IDXGIDevice* dxgiDevice = nullptr;
    if (FAILED(g_pd3dDevice->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&dxgiDevice))) || !dxgiDevice) {
        return;
    }

    IDXGIAdapter* adapter = nullptr;
    if (FAILED(dxgiDevice->GetAdapter(&adapter)) || !adapter) {
        dxgiDevice->Release();
        return;
    }

    IDXGIAdapter3* adapter3 = nullptr;
    if (SUCCEEDED(adapter->QueryInterface(__uuidof(IDXGIAdapter3), reinterpret_cast<void**>(&adapter3))) && adapter3) {
        DXGI_QUERY_VIDEO_MEMORY_INFO info{};
        if (SUCCEEDED(adapter3->QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &info))) {
            megabytes = static_cast<float>(info.CurrentUsage) / (1024.0f * 1024.0f);
            if (!hasProcessGpuUsage && info.Budget > 0) {
                percent = std::clamp(static_cast<float>(info.CurrentUsage) / static_cast<float>(info.Budget) * 100.0f, 0.0f, 100.0f);
            }
        }
        adapter3->Release();
    }

    adapter->Release();
    dxgiDevice->Release();
}

// ---------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------
int WINAPI WinMain(HINSTANCE hInstance, HINSTANCE /*hPrevInstance*/, LPSTR /*lpCmdLine*/, int /*nCmdShow*/) {
    // Ensure only one instance of GraffitiRenderer is running
    HANDLE hMutex = CreateMutexA(nullptr, TRUE, "GraffitiRenderer_Mutex");
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        CloseHandle(hMutex);
        return 0; // Exit silently if another instance is already running
    }

    // Initialize COM for WIC
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);

    // Set Windows timer resolution to 1ms for accurate Sleep() calls.
    // Without this, Sleep(1) can sleep for up to 15.6ms (default granularity),
    // causing software FPS caps to run at half their target rate.
    timeBeginPeriod(1);

    // Make the application DPI aware so it gets true physical monitor resolution, not scaled resolution!
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

    InitConsole();
    std::cout << "GraffitiRenderer Starting...\n";

    // ---- Find WorkerW ----
    HWND workerW = GetWorkerW();
    if (!workerW) {
        std::cout << "Failed to find WorkerW. Exiting.\n";
        MessageBox(nullptr, "Failed to find WorkerW.", "Initialization Error", MB_OK | MB_ICONERROR);
        return 1;
    }
    std::cout << "WorkerW found! HWND: 0x" << std::hex << reinterpret_cast<uintptr_t>(workerW) << std::dec << "\n";

    // ---- Register window class ----
    WNDCLASSEX wc = {};
    wc.cbSize        = sizeof(WNDCLASSEX);
    wc.style         = CS_CLASSDC;
    wc.lpfnWndProc   = WndProc;
    wc.hInstance     = hInstance;
    wc.hCursor       = LoadCursor(nullptr, IDC_ARROW);
    wc.lpszClassName = "GraffitiClass";

    if (!RegisterClassEx(&wc)) {
        std::cout << "RegisterClassEx failed.\n";
        MessageBox(nullptr, "RegisterClassEx failed.", "Initialization Error", MB_OK | MB_ICONERROR);
        return 1;
    }

    // ---- Primary monitor resolution ----
    int screenWidth  = GetSystemMetrics(SM_CXSCREEN);
    int screenHeight = GetSystemMetrics(SM_CYSCREEN);
    std::cout << "Screen: " << screenWidth << "x" << screenHeight << "\n";

    // ---- Create borderless popup window ----
    // NOTE: Do NOT use WS_VISIBLE here. The window must start hidden and only
    // become visible after a plugin has loaded its wallpaper texture
    // (g_hasWallpaperLoaded). Creating it visible would flash a black rectangle.
    g_hwnd = CreateWindowEx(
        WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
        wc.lpszClassName,
        "GraffitiRenderer",
        WS_POPUP,
        0, 0, screenWidth, screenHeight,
        nullptr,    // NO parent during creation to avoid cross-thread ownership locking
        nullptr,
        hInstance,
        nullptr
    );

    if (!g_hwnd) {
        std::cout << "CreateWindowEx failed (error " << GetLastError() << ").\n";
        MessageBox(nullptr, "CreateWindowEx failed.", "Initialization Error", MB_OK | MB_ICONERROR);
        UnregisterClass(wc.lpszClassName, hInstance);
        return 1;
    }

    g_workerw = workerW;

    std::cout << "Renderer HWND: 0x" << std::hex << reinterpret_cast<uintptr_t>(g_hwnd) << std::dec << "\n";
    std::cout << "Icons parent HWND: 0x" << std::hex << reinterpret_cast<uintptr_t>(g_iconsParent) << std::dec << "\n";

    // Register for session lock/unlock notifications
    WTSRegisterSessionNotification(g_hwnd, NOTIFY_FOR_THIS_SESSION);

    // ---- Initialize Direct3D ----
    if (!InitD3D(g_hwnd, screenWidth, screenHeight)) {
        MessageBox(nullptr, "Failed to initialize Direct3D.", "Initialization Error", MB_OK | MB_ICONERROR);
        CleanupDeviceD3D();
        DestroyWindow(g_hwnd);
        UnregisterClass(wc.lpszClassName, hInstance);
        return 1;
    }

    // ---- Setup Plugin System ----
    int processingWidth, processingHeight;
    ComputeProcessingResolution(screenWidth, screenHeight, QualityManager::GetResolutionScale(), processingWidth, processingHeight);

    std::cout << "Computed Core Processing Resolution: " << processingWidth << "x" << processingHeight << "\n";

    g_pluginContext.device = g_pd3dDevice;
    g_pluginContext.context = g_pd3dDeviceContext;
    g_pluginContext.swapChain = g_pSwapChain;
    g_pluginContext.processingWidth = processingWidth;
    g_pluginContext.processingHeight = processingHeight;
    g_pluginContext.screenWidth = screenWidth;
    g_pluginContext.screenHeight = screenHeight;
    g_pluginContext.mainRenderTargetView = g_mainRenderTargetView;

    char exePath[MAX_PATH];
    GetModuleFileNameA(NULL, exePath, MAX_PATH);
    std::string exeDir = exePath;
    exeDir = exeDir.substr(0, exeDir.find_last_of("\\/"));
    
    std::string pluginsDir = exeDir + "\\plugins";

    g_pluginLoader.LoadAllPlugins(pluginsDir);

    // Convert to WS_CHILD and parent to the visible desktop window (g_iconsParent).
    // g_iconsParent holds SHELLDLL_DefView (icons). By being a child of this visible
    // window and z-ordered behind DefView, our effect renders above the wallpaper
    // but below the icons — exactly what we need.
    if (g_iconsParent) {
        LONG style = GetWindowLongA(g_hwnd, GWL_STYLE);
        style &= ~WS_POPUP;
        style |= WS_CHILD;
        SetWindowLongA(g_hwnd, GWL_STYLE, style);

        LONG exStyle = GetWindowLongA(g_hwnd, GWL_EXSTYLE);
        exStyle |= WS_EX_TRANSPARENT;
        SetWindowLongA(g_hwnd, GWL_EXSTYLE, exStyle);

        SetWindowPos(g_hwnd, nullptr, 0, 0, 0, 0,
            SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER);

        SetParent(g_hwnd, g_iconsParent);

        if (GetParent(g_hwnd) != g_iconsParent) {
            std::cout << "[Core] Failed to attach renderer to the desktop icons host; keeping it hidden.\n";
            ShowWindow(g_hwnd, SW_HIDE);
        }

        if (g_defView) {
            SetWindowPos(g_hwnd, g_defView, 0, 0, screenWidth, screenHeight, SWP_NOACTIVATE);
        } else {
            SetWindowPos(g_hwnd, HWND_BOTTOM, 0, 0, screenWidth, screenHeight, SWP_NOACTIVATE);
        }

        std::cout << "[Core] Parented to icons container 0x" << std::hex
                  << reinterpret_cast<uintptr_t>(g_iconsParent) << ", behind DefView 0x"
                  << reinterpret_cast<uintptr_t>(g_defView) << std::dec << "\n";

        // Force swap chain to adapt to the new window hierarchy
        g_pd3dDeviceContext->OMSetRenderTargets(0, nullptr, nullptr);
        CleanupRenderTarget();
        g_pSwapChain->ResizeBuffers(0, screenWidth, screenHeight, DXGI_FORMAT_UNKNOWN, 0);
        CreateRenderTarget();
        g_pluginContext.mainRenderTargetView = g_mainRenderTargetView;
    }

    ShowWindow(g_hwnd, SW_HIDE);

    // ---- Setup Power Manager & timer ----
    PowerManager::Initialize(g_hwnd);
    IPCServer::Start();

    SetTimer(g_hwnd, 2, 500, nullptr);

    // ---- Message loop ----
    MSG msg = {};
    bool isRunning = true;
    while (isRunning) {
        while (PeekMessage(&msg, nullptr, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) {
                isRunning = false;
                break;
            }
            TranslateMessage(&msg);
            DispatchMessage(&msg);
        }

        if (!isRunning) break;

        // Track input independently of frame pacing, then deliver the newest
        // position on the next actual frame (not only on the exact mouse tick).
        POINT pt;
        static POINT lastPt = { -1, -1 };
        static bool mouseDirty = false;
        const bool hasCursor = GetCursorPos(&pt) != FALSE;
        if (hasCursor && (pt.x != lastPt.x || pt.y != lastPt.y)) {
            lastPt = pt;
            mouseDirty = true;
            PowerManager::OnMouseMove();
        }

        int fpsCap = QualityManager::GetFpsCap();
        // The auto-detected cap (30 on integrated GPUs) budgets effects that
        // draw every frame. An on-demand plugin draws only while its content
        // moves, so it follows the display's refresh rate (VSync) for smooth
        // motion and costs nothing at rest. A cap the user chose still applies.
        // A plugin with its own FPS setting (3D mode) uses it instead.
        int pluginFps = 0;
        if (g_pluginLoader.ActiveFpsCap(pluginFps)) fpsCap = pluginFps;
        else if (!QualityManager::IsFpsCapUserSet() && g_pluginLoader.ActiveRendersOnDemand()) fpsCap = 0;
        const bool paused = PowerManager::IsPaused();
        // A plugin with its own frame pacing (3D, video) is not slowed to
        // 10 FPS when the mouse is idle: a playing video must stay smooth.
        bool shouldRender = PowerManager::ShouldRenderFrame(fpsCap, !g_pluginLoader.ActiveFpsCap(pluginFps));
        static bool wasPaused = false;

        if (!paused && wasPaused) {
            // We just transitioned from Paused to Active
            if (IEffectPlugin* plugin = g_pluginLoader.GetActivePlugin()) {
                if (plugin->OnResume) {
                    plugin->OnResume();
                }
                
                mouseDirty = true;
            }
        }
        wasPaused = paused;
        if (shouldRender && mouseDirty && hasCursor) {
            if (IEffectPlugin* plugin = g_pluginLoader.GetActivePlugin()) {
                if (plugin->OnMouseMove) plugin->OnMouseMove(pt.x, pt.y);
            }
            mouseDirty = false;
        }
        
        // Process IPC Commands
        auto cmds = IPCServer::GetPendingCommands();
        for (const auto& cmd : cmds) {
            if (cmd.cmd == "apply_wallpaper") {
                PowerManager::OnMouseMove();
                std::cout << "[main.cpp] Received apply_wallpaper cmd.\n";
                std::cout << "[main.cpp] -> layerA: " << cmd.strArg1 << "\n";
                g_lastLayerA = cmd.strArg1;
                g_lastLayerB = cmd.strArg2;
                IEffectPlugin* plugin = g_pluginLoader.GetActivePlugin();
                if (!plugin) {
                    std::cout << "[main.cpp] -> FAILED: No active plugin found to load and render the image.\n";
                } else {
                    if (plugin->OnWallpaperChanged) {
                        std::cout << "[main.cpp] -> Delegating to active plugin...\n";
                        WallpaperLayers layers = { g_lastLayerA.c_str(), g_lastLayerB.c_str() };
                        plugin->OnWallpaperChanged(&layers);
                        g_hasWallpaperLoaded = true;
                        g_needsRepaint = true;
                    } else {
                        std::cout << "[main.cpp] -> FAILED: Active plugin missing OnWallpaperChanged.\n";
                    }
                }

                // Save the user's original wallpaper before we touch the registry.
                // Only captured once — subsequent apply_wallpaper calls keep the
                // very first original so we can always revert to it.
                if (g_originalWallpaper.empty()) {
                    char origWp[MAX_PATH] = {0};
                    HKEY hKey;
                    if (RegOpenKeyExA(HKEY_CURRENT_USER, "Control Panel\\Desktop", 0, KEY_READ, &hKey) == ERROR_SUCCESS) {
                        DWORD cbData = sizeof(origWp);
                        RegQueryValueExA(hKey, "Wallpaper", nullptr, nullptr, (LPBYTE)origWp, &cbData);
                        RegCloseKey(hKey);
                    }
                    g_originalWallpaper = origWp;
                    std::cout << "[main.cpp] -> Saved original wallpaper: " << g_originalWallpaper << "\n";
                }

                // Quietly update the Windows registry wallpaper path so that
                // the correct image shows after the effect is removed.
                // SPIF_UPDATEINIFILE writes to the registry WITHOUT broadcasting
                // WM_SETTINGCHANGE, so Explorer does NOT rebuild WorkerW.
                if (!g_lastLayerA.empty() && !IsSceneFile(g_lastLayerA)) {
                    SystemParametersInfoA(
                        SPI_SETDESKWALLPAPER, 0, (void*)g_lastLayerA.c_str(),
                        SPIF_UPDATEINIFILE);
                    std::cout << "[main.cpp] -> Registry wallpaper updated (no broadcast).\n";
                }
            } else if (cmd.cmd == "set_effect") {
                PowerManager::OnMouseMove();
                IEffectPlugin* oldPlugin = g_pluginLoader.GetActivePlugin();
                g_pluginLoader.SetActivePlugin(cmd.strArg1);
                IEffectPlugin* newPlugin = g_pluginLoader.GetActivePlugin();
                if (newPlugin && newPlugin != oldPlugin) {
                    if (oldPlugin && oldPlugin->Shutdown) {
                        oldPlugin->Shutdown();
                    }
                    ResetGPUState();
                    
                    if (newPlugin->Initialize) {
                        newPlugin->Initialize(&g_pluginContext);
                    }
                    // A scene file (3D model, live video) belongs to the plugin
                    // that wrote it; wait for the UI's apply_wallpaper instead
                    // of handing it to a different plugin.
                    if (IsSceneFile(g_lastLayerA)) {
                        g_lastLayerA.clear();
                        g_lastLayerB.clear();
                        g_hasWallpaperLoaded = false;
                    }
                    if (newPlugin->OnWallpaperChanged && !g_lastLayerA.empty()) {
                        WallpaperLayers layers = { g_lastLayerA.c_str(), g_lastLayerB.c_str() };
                        newPlugin->OnWallpaperChanged(&layers);
                        g_hasWallpaperLoaded = true;
                    }
                } else if (newPlugin && newPlugin == oldPlugin) {
                    if (newPlugin->OnWallpaperChanged && !g_lastLayerA.empty()) {
                        WallpaperLayers layers = { g_lastLayerA.c_str(), g_lastLayerB.c_str() };
                        newPlugin->OnWallpaperChanged(&layers);
                        g_hasWallpaperLoaded = true;
                    }
                }
            } else if (cmd.cmd == "set_quality_tier") {
                if (cmd.strArg1 == "low") QualityManager::SetQualityTierOverride(QUALITY_TIER_LOW);
                else if (cmd.strArg1 == "balanced") QualityManager::SetQualityTierOverride(QUALITY_TIER_BALANCED);
                else if (cmd.strArg1 == "high") QualityManager::SetQualityTierOverride(QUALITY_TIER_HIGH);
            } else if (cmd.cmd == "set_fps_cap") {
                QualityManager::SetFpsCap((int)cmd.floatArg);
                IPCServer::UpdateQualitySnapshot(QualityManager::GetFpsCap(), QualityManager::GetResolutionScale());
            } else if (cmd.cmd == "set_resolution_scale") {
                ApplyResolutionScale(cmd.floatArg);
                IPCServer::UpdateQualitySnapshot(QualityManager::GetFpsCap(), QualityManager::GetResolutionScale());
            } else if (cmd.cmd == "set_quality_auto") {
                QualityManager::ApplyAutoDetected();
                ApplyResolutionScale(QualityManager::GetResolutionScale()); // physically applies + reinits active plugin if needed
                IPCServer::UpdateQualitySnapshot(QualityManager::GetFpsCap(), QualityManager::GetResolutionScale());
            } else if (cmd.cmd == "set_setting") {
                if (cmd.strArg1 == "engine.idleTimeout") {
                    PowerManager::SetIdleTimeout(cmd.floatArg);
                    std::cout << "[main] Engine setting applied: idleTimeout = " << cmd.floatArg << "\n";
                } else if (cmd.strArg1 == "engine.pauseHidden") {
                    PowerManager::SetPauseHidden(cmd.floatArg > 0.5f);
                    std::cout << "[main] Engine setting applied: pauseHidden = " << (cmd.floatArg > 0.5f) << "\n";
                } else if (cmd.strArg1 == "engine.pauseFullscreen") {
                    PowerManager::SetPauseFullscreen(cmd.floatArg > 0.5f);
                    std::cout << "[main] Engine setting applied: pauseFullscreen = " << (cmd.floatArg > 0.5f) << "\n";
                } else if (cmd.strArg1 == "engine.pauseBattery") {
                    PowerManager::SetPauseBattery(cmd.floatArg > 0.5f);
                    std::cout << "[main] Engine setting applied: pauseBattery = " << (cmd.floatArg > 0.5f) << "\n";
                } else if (cmd.strArg1 == "engine.pauseSessionLocked") {
                    PowerManager::SetPauseSessionLocked(cmd.floatArg > 0.5f);
                    std::cout << "[main] Engine setting applied: pauseSessionLocked = " << (cmd.floatArg > 0.5f) << "\n";
                } else if (cmd.strArg1 == "engine.preferredGPU") {
                    char appData[MAX_PATH];
                    if (GetEnvironmentVariableA("APPDATA", appData, MAX_PATH) > 0) {
                        std::string path = std::string(appData) + "\\Graffiti\\renderer.cfg";
                        std::ofstream file(path);
                        if (file.is_open()) {
                            file << "preferredGPU=" << cmd.strArg2 << "\n";
                        }
                    }
                    std::cout << "[main] Engine setting applied: preferredGPU = " << cmd.strArg2 << " (Restarting...)\n";
                    PostQuitMessage(0);
                } else {
                    IEffectPlugin* plugin = g_pluginLoader.GetActivePlugin();
                    if (plugin && plugin->OnSettingChanged) {
                        plugin->OnSettingChanged(cmd.strArg1.c_str(), cmd.floatArg);
                    }
                }
            } else if (cmd.cmd == "remove_effect" || cmd.cmd == "clear_wallpaper") {
                std::cout << "[main.cpp] Received " << cmd.cmd << " cmd.\n";
                IEffectPlugin* oldPlugin = g_pluginLoader.GetActivePlugin();
                if (oldPlugin) {
                    std::cout << "[main.cpp] -> Shutting down active plugin...\n";
                    if (oldPlugin->Shutdown) oldPlugin->Shutdown();
                    std::cout << "[main.cpp] -> Resetting GPU state...\n";
                    ResetGPUState();
                } else {
                    std::cout << "[main.cpp] -> No active plugin to shut down.\n";
                }
                std::cout << "[main.cpp] -> Setting active plugin to none...\n";
                g_pluginLoader.SetActivePlugin("");
                g_hasWallpaperLoaded = false;

                if (IsWindowVisible(g_hwnd)) {
                    ShowWindow(g_hwnd, SW_HIDE);
                }

                // Restore the user's original desktop wallpaper.
                // Use SPIF_UPDATEINIFILE (not SPIF_SENDCHANGE) to avoid
                // broadcasting WM_SETTINGCHANGE which causes Explorer to
                // rebuild WorkerW — racing with web_wallpaper attachment.
                if (!g_originalWallpaper.empty()) {
                    std::cout << "[main.cpp] -> Restoring original wallpaper: " << g_originalWallpaper << "\n";
                    SystemParametersInfoA(SPI_SETDESKWALLPAPER, 0,
                        (void*)g_originalWallpaper.c_str(), SPIF_UPDATEINIFILE);
                    g_originalWallpaper.clear();
                }

                std::cout << "[main.cpp] -> Active plugin is now: " << g_pluginLoader.GetActivePluginName() << "\n";
            } else if (cmd.cmd == "quit") {
                std::cout << "[main] Received quit command. Exiting.\n";
                isRunning = false;
                break;
            }
        }

        // Lets an async-loading plugin finish its load while drawing is paused.
        g_pluginLoader.ActivePoll();

        // Plugins that know nothing changed (e.g. a settled 3D scene) let the
        // flip-model swap chain keep showing the last frame at ~0% GPU.
        if (shouldRender && !g_needsRepaint && !g_pluginLoader.ActiveWantsFrame()) {
            shouldRender = false;
        }

        if (shouldRender || (g_needsRepaint && g_hasWallpaperLoaded)) {
            g_needsRepaint = false;
            auto beforeRender = std::chrono::high_resolution_clock::now();
            Render(fpsCap, !paused);
            auto afterRender = std::chrono::high_resolution_clock::now();
            float renderMs = std::chrono::duration<float, std::milli>(afterRender - beforeRender).count();
            
            // Safeguard against VSync failure or early returns (e.g. DXGI_STATUS_OCCLUDED)
            // If the frame took less than 1ms, VSync did not block. Sleep to prevent 100% CPU lockup.
            if (renderMs < 1.0f) {
                Sleep(1);
            }
            
            s_framesInWindow++;
            float windowElapsed = std::chrono::duration<float>(std::chrono::steady_clock::now() - s_fpsWindowStart).count();
            if (windowElapsed >= 1.0f) {
                s_measuredFps = s_framesInWindow / windowElapsed;
                s_framesInWindow = 0;
                s_fpsWindowStart = std::chrono::steady_clock::now();
            }
            
        } else {
            Sleep(1);
        }

        // Keep lifecycle status fresh while paused or without a plugin;
        // telemetry must not depend on the window being actively drawn.
        static auto lastStatusUpdate = std::chrono::steady_clock::time_point{};
        const auto statusNow = std::chrono::steady_clock::now();
        if (statusNow - lastStatusUpdate >= std::chrono::seconds(1)) {
            lastStatusUpdate = statusNow;
            StatusSnapshot snap;
            snap.fps = paused ? 0.0f : s_measuredFps;
            snap.cpu = ReadProcessCpuPercent();
            snap.ramPercent = ReadProcessRamPercent();
            ReadGpuMemoryUsage(snap.gpuPercent, snap.gpuMemMB);

            int stateEnum = PowerManager::GetState();
            stateEnum = std::max(0, std::min(stateEnum, 7));
            const char* states[] = {"VISIBLE_ACTIVE", "VISIBLE_IDLE_LOW_FPS", "IDLE_PAUSED", "HIDDEN_OCCLUDED", "HIDDEN_FULLSCREEN", "HIDDEN_BATTERY", "HIDDEN_SESSION_LOCKED", "HIDDEN_REMOTE_SESSION"};
            snap.state = states[stateEnum];
            snap.fpsCap = fpsCap;   // effective cap (a plugin may override the global one)
            snap.resolutionScale = QualityManager::GetResolutionScale();

            int tierEnum = QualityManager::GetCurrentTier()->level;
            tierEnum = std::max(0, std::min(tierEnum, 2));
            const char* tiers[] = {"LOW", "BALANCED", "HIGH"};
            snap.tier = tiers[tierEnum];
            snap.activePlugin = g_pluginLoader.GetActivePluginName();
            snap.pluginStatus = g_pluginLoader.ActiveStatus();
            IPCServer::UpdateStatus(snap);
        }
    }

    WTSUnRegisterSessionNotification(g_hwnd);

    // ---- Cleanup ----
    IPCServer::Stop();
    CleanupDeviceD3D();
    DestroyWindow(g_hwnd);
    UnregisterClass(wc.lpszClassName, hInstance);

    std::cout << "GraffitiRenderer Exiting cleanly.\n";
    timeEndPeriod(1);  // Restore default timer resolution

    // Restore the user's original desktop wallpaper if we changed it.
    if (!g_originalWallpaper.empty()) {
        std::cout << "[Core] Restoring original wallpaper on exit: " << g_originalWallpaper << "\n";
        SystemParametersInfoA(SPI_SETDESKWALLPAPER, 0,
            (void*)g_originalWallpaper.c_str(), SPIF_SENDCHANGE);
    }

    return 0;
}
