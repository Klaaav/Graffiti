#pragma once
#include <string>
#include <cstdint>
#include "../plugins/interface/PluginAPI.h"

class QualityManager {
public:
    static void Initialize(uint64_t vramMB, const std::string& adapterName);
    static void ApplyAutoDetected();
    static void SetFpsCap(int fps);
    static int GetFpsCap();
    // True once the user picked an FPS cap; false while it is auto-detected.
    static bool IsFpsCapUserSet();
    static void SetResolutionScale(float scale);
    static float GetResolutionScale();

    static void SetQualityTierOverride(QualityTierLevel level);
    static const QualityTier* GetCurrentTier();
    static bool HasTierChanged();
    static void ClearTierChangedFlag();

private:
    static QualityTier s_currentTier;
    static bool s_tierChanged;
    static QualityTier GetTierSettings(QualityTierLevel level);
};
