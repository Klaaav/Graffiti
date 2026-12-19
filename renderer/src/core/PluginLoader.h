#pragma once
#include <string>
#include <vector>
#include <windows.h>
#include "../plugins/interface/PluginAPI.h"

// Optional extensions a plugin may export (looked up with GetProcAddress, so
// older plugins keep working unchanged):
//   int GraffitiPlugin_WantsFrame()       0 = nothing changed, skip rendering
//   int GraffitiPlugin_IsContentReady()   0 = do not present yet
//   int GraffitiPlugin_GetStatus(char*, int)  human-readable status line
//   int GraffitiPlugin_FpsCap()           the plugin's own FPS setting (0 = VSync);
//                                         overrides the global cap while active
//   void GraffitiPlugin_Poll()            main-thread housekeeping, called every
//                                         loop iteration even while paused
typedef int (*PFN_GraffitiWantsFrame)();
typedef int (*PFN_GraffitiIsContentReady)();
typedef int (*PFN_GraffitiGetStatus)(char* buffer, int capacity);
typedef void (*PFN_GraffitiPoll)();
typedef int (*PFN_GraffitiFpsCap)();

struct LoadedPlugin {
    std::string name;
    HMODULE handle;
    IEffectPlugin* effect;
    PFN_GraffitiWantsFrame wantsFrame = nullptr;
    PFN_GraffitiIsContentReady isContentReady = nullptr;
    PFN_GraffitiGetStatus getStatus = nullptr;
    PFN_GraffitiPoll poll = nullptr;
    PFN_GraffitiFpsCap fpsCap = nullptr;
};

class PluginLoader {
public:
    PluginLoader();
    ~PluginLoader();

    void LoadAllPlugins(const std::string& directory);
    void UnloadAllPlugins();

    IEffectPlugin* GetActivePlugin() const;
    std::string GetActivePluginName() const;
    void SetActivePlugin(const std::string& name);

    // Optional-extension helpers for the active plugin (sensible defaults when
    // the plugin does not export the hook).
    bool ActiveWantsFrame() const;
    bool ActiveContentReady() const;
    std::string ActiveStatus() const;
    void ActivePoll() const;
    // The active plugin draws only when something changed (exports WantsFrame).
    bool ActiveRendersOnDemand() const;
    // The active plugin's own FPS setting, if it has one (0 = VSync).
    bool ActiveFpsCap(int& fps) const;

    size_t GetPluginCount() const;
    IEffectPlugin* GetPlugin(size_t index) const;

private:
    std::vector<LoadedPlugin> m_plugins;
    int m_activeIndex = -1;
};

