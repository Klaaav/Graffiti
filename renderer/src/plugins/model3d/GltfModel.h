#pragma once
// CPU-side description of a glTF model after baking: every node instance,
// skin rest pose and morph default has already been applied, so all vertices
// are in glTF world space (right-handed, +Y up, metres). Primitives that share
// a material are merged into a single draw group.

#include <atomic>
#include <cstdint>
#include <string>
#include <vector>

namespace m3d {

// Material flag bits — keep in sync with M3D_ModelPS.hlsl and the GLSL port.
enum MaterialFlags : uint32_t {
    MF_BASE_TEX      = 0x001,
    MF_MR_TEX        = 0x002,
    MF_NORMAL_TEX    = 0x004,
    MF_OCCLUSION_TEX = 0x008,
    MF_EMISSIVE_TEX  = 0x010,
    MF_TANGENTS      = 0x020,
    MF_VERTEX_COLOR  = 0x040,
    MF_DOUBLE_SIDED  = 0x080,
    MF_UNLIT         = 0x100,
};

enum AlphaMode : uint32_t { ALPHA_OPAQUE = 0, ALPHA_MASK = 1, ALPHA_BLEND = 2 };

enum TextureSlot : int {
    SLOT_BASE = 0, SLOT_MR = 1, SLOT_NORMAL = 2, SLOT_OCCLUSION = 3, SLOT_EMISSIVE = 4,
    SLOT_COUNT = 5
};

#pragma pack(push, 1)
struct Vertex {
    float pos[3];
    float nrm[3];
    float tan[4];
    float uv0[2];
    float uv1[2];
    uint16_t col[4];   // linear RGBA, UNORM16
};
#pragma pack(pop)
static_assert(sizeof(Vertex) == 64, "Vertex layout must match the input layout");

struct Image {
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t mipCount = 0;
    bool srgb = true;
    std::vector<uint8_t> pixels;     // RGBA8, all mips packed tightly
    std::vector<size_t> mipOffsets;  // byte offset of each mip in pixels
};

struct Material {
    float baseColor[4] = { 1, 1, 1, 1 };
    float emissive[3] = { 0, 0, 0 };
    float specularColor[3] = { 1, 1, 1 };
    float specularFactor = 1.0f;
    float metallic = 1.0f;
    float roughness = 1.0f;
    float normalScale = 1.0f;
    float occlusionStrength = 1.0f;
    float alphaCutoff = 0.5f;
    float clearcoat = 0.0f;
    float clearcoatRoughness = 0.0f;
    float transmission = 0.0f;
    float ior = 1.5f;
    uint32_t flags = 0;
    uint32_t alphaMode = ALPHA_OPAQUE;
    uint32_t texCoordMask = 0;           // bit per slot: 1 = TEXCOORD_1
    int texture[SLOT_COUNT] = { -1, -1, -1, -1, -1 };  // index into Model::images
    float uv[SLOT_COUNT][6] = {};        // 2x3 affine per slot (KHR_texture_transform)

    Material() {
        for (auto& m : uv) { m[0] = 1; m[1] = 0; m[2] = 0; m[3] = 0; m[4] = 1; m[5] = 0; }
    }
};

struct DrawGroup {
    uint32_t indexStart = 0;
    uint32_t indexCount = 0;
    uint32_t material = 0;
    float center[3] = { 0, 0, 0 };
};

struct Model {
    std::vector<Vertex> vertices;
    std::vector<uint32_t> indices;
    std::vector<Material> materials;
    std::vector<Image> images;
    std::vector<DrawGroup> groups;
    float boundsMin[3] = { 0, 0, 0 };
    float boundsMax[3] = { 0, 0, 0 };
    std::string warnings;
};

struct LoadLimits {
    uint32_t maxTextureSize = 2048;
    uint64_t maxFileBytes = 512ull * 1024 * 1024;
    uint64_t maxVertices = 8'000'000;
    uint64_t maxIndices = 30'000'000;
};

// Returns false and fills `error` with a user-facing reason on failure.
// `cancel` is polled between expensive steps; when it becomes true the load
// stops early and returns false with error "cancelled".
bool LoadGlb(const std::wstring& path, const LoadLimits& limits,
             const std::atomic<bool>* cancel, Model& out, std::string& error);

} // namespace m3d
