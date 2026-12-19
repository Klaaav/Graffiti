#pragma once
// Scene description written by the Graffiti app (%APPDATA%\Graffiti\model3d\scene.json).
// Value ranges and defaults are shared with ui/src/model3d/sceneSchema.ts.

#include <string>

namespace m3d {

struct SceneConfig {
    std::wstring modelPath;          // absolute, inside the scene folder
    bool bgIsImage = false;
    std::wstring bgImagePath;        // absolute, inside the scene folder
    float bgColor[3] = { 0.043f, 0.039f, 0.031f };

    // Placement. posX/posY are in screen half-extents ([-1,1] spans the screen
    // edge to edge at the model plane); rotations are degrees (Euler XYZ).
    float posX = 0.0f, posY = 0.0f, scale = 0.7f;
    float rotX = 0.0f, rotY = 0.0f, rotZ = 0.0f;

    // Cursor interaction.
    float yawRange = 25.0f;          // max degrees left/right
    float pitchRange = 12.0f;        // max degrees up/down
    float smoothing = 0.5f;          // 0 = snappy, 1 = floaty
    bool invert = false;             // true: turn away from the cursor

    // Lighting.
    float exposure = 1.0f;
    float environment = 1.0f;
    float keyLight = 1.0f;

    // Performance (3D mode's own settings; they take priority over the global
    // FPS cap and resolution scale while this plugin is active).
    float fps = 0.0f;                // 0 = follow the display (VSync); else 15..240
    float renderScale = 1.0f;        // 0.5..1, fraction of native resolution
};

// Parses and validates scene.json. Every number is clamped to its range and
// every path must resolve inside the folder that contains scene.json.
bool LoadSceneConfig(const std::wstring& scenePath, SceneConfig& out, std::string& error);

// Live update from the app ("model3d.<field>"). Returns true if the key was
// recognised (the value is clamped like the file values).
bool ApplySceneSetting(SceneConfig& config, const char* key, float value);

std::wstring Utf8ToWide(const std::string& s);

} // namespace m3d
