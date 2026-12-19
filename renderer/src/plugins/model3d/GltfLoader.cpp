// GltfLoader.cpp — parses a .glb with cgltf and bakes it into a static, world
// space model (see GltfModel.h).
//
// Correctness fixes over the previous 3D engine (each was a source of wrong
// colours or missing parts):
//   * only nodes reachable from the active scene are drawn (no duplicates);
//   * mirrored nodes (negative determinant) get their winding flipped instead
//     of being back-face culled away;
//   * skinned meshes are posed with their joints (glTF ignores the mesh node's
//     own transform for skins) instead of the node transform;
//   * morph target default weights are applied;
//   * COLOR_0 vertex colours, TEXCOORD_1, KHR_texture_transform, sparse and
//     quantised accessors, triangle strips and fans are all honoured;
//   * glTF material defaults follow the spec, and images shared between
//     materials are decoded and uploaded once.
//
// Security: the file is fully validated by cgltf before use, external file
// references are rejected (only GLB-embedded or data: URIs are read), every
// index is bounds-checked, and size limits cap memory use.

#define NOMINMAX
#define CGLTF_IMPLEMENTATION
#include "../../third_party/cgltf/cgltf.h"

#include "GltfModel.h"
#include "ImageDecode.h"

#include <windows.h>
#include <algorithm>
#include <cfloat>
#include <cmath>
#include <cstring>
#include <initializer_list>
#include <limits>
#include <map>
#include <memory>
#include <set>
#include <unordered_map>

namespace m3d {
namespace {

// ---------------------------------------------------------------------------
// Small column-major 4x4 helpers (glTF convention)
// ---------------------------------------------------------------------------
struct Mat4 {
    float m[16];
};

Mat4 Identity() {
    Mat4 r{};
    r.m[0] = r.m[5] = r.m[10] = r.m[15] = 1.0f;
    return r;
}

Mat4 Mul(const Mat4& a, const Mat4& b) {
    Mat4 r{};
    for (int c = 0; c < 4; ++c)
        for (int row = 0; row < 4; ++row) {
            float s = 0.0f;
            for (int k = 0; k < 4; ++k) s += a.m[k * 4 + row] * b.m[c * 4 + k];
            r.m[c * 4 + row] = s;
        }
    return r;
}

void AddScaled(Mat4& acc, const Mat4& m, float w) {
    for (int i = 0; i < 16; ++i) acc.m[i] += m.m[i] * w;
}

float Det3(const Mat4& a) {
    const float* m = a.m;
    return m[0] * (m[5] * m[10] - m[9] * m[6]) -
           m[4] * (m[1] * m[10] - m[9] * m[2]) +
           m[8] * (m[1] * m[6] - m[5] * m[2]);
}

// Inverse-transpose of the upper 3x3, stored column-major in out[9].
void NormalMatrix(const Mat4& a, float out[9]) {
    const float* m = a.m;
    float c[9];
    c[0] = m[5] * m[10] - m[9] * m[6];
    c[1] = m[8] * m[6] - m[4] * m[10];
    c[2] = m[4] * m[9] - m[8] * m[5];
    c[3] = m[9] * m[2] - m[1] * m[10];
    c[4] = m[0] * m[10] - m[8] * m[2];
    c[5] = m[8] * m[1] - m[0] * m[9];
    c[6] = m[1] * m[6] - m[5] * m[2];
    c[7] = m[4] * m[2] - m[0] * m[6];
    c[8] = m[0] * m[5] - m[4] * m[1];
    float det = Det3(a);
    if (std::fabs(det) < 1e-30f) det = 1.0f;
    // c is the cofactor matrix laid out column-major (c[col*3+row]); the
    // inverse-transpose is cofactor / det.
    const float inv = 1.0f / det;
    for (int i = 0; i < 9; ++i) out[i] = c[i] * inv;
}

void XformPoint(const Mat4& a, const float p[3], float o[3]) {
    const float* m = a.m;
    for (int i = 0; i < 3; ++i) o[i] = m[i] * p[0] + m[4 + i] * p[1] + m[8 + i] * p[2] + m[12 + i];
}

void XformDir(const Mat4& a, const float v[3], float o[3]) {
    const float* m = a.m;
    for (int i = 0; i < 3; ++i) o[i] = m[i] * v[0] + m[4 + i] * v[1] + m[8 + i] * v[2];
}

void Xform3(const float n[9], const float v[3], float o[3]) {
    for (int i = 0; i < 3; ++i) o[i] = n[i] * v[0] + n[3 + i] * v[1] + n[6 + i] * v[2];
}

bool Normalize(float v[3]) {
    float l = std::sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
    if (!(l > 1e-20f) || !std::isfinite(l)) return false;
    v[0] /= l; v[1] /= l; v[2] /= l;
    return true;
}

bool IsFinite3(const float v[3]) {
    return std::isfinite(v[0]) && std::isfinite(v[1]) && std::isfinite(v[2]);
}

uint16_t ToUnorm16(float v) {
    if (!(v > 0.0f)) return 0;
    if (v >= 1.0f) return 65535;
    return static_cast<uint16_t>(std::lround(v * 65535.0f));
}

// ---------------------------------------------------------------------------
// RAII + IO
// ---------------------------------------------------------------------------
struct CgltfDeleter {
    void operator()(cgltf_data* d) const { if (d) cgltf_free(d); }
};

bool ReadWholeFile(const std::wstring& path, uint64_t maxBytes, std::vector<uint8_t>& out, std::string& error) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                           FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (h == INVALID_HANDLE_VALUE) { error = "model file could not be opened"; return false; }
    LARGE_INTEGER size{};
    bool ok = GetFileSizeEx(h, &size) != 0;
    if (!ok || size.QuadPart <= 20) { CloseHandle(h); error = "model file is empty or unreadable"; return false; }
    if (static_cast<uint64_t>(size.QuadPart) > maxBytes) { CloseHandle(h); error = "model file is larger than 512 MB"; return false; }
    try {
        out.resize(static_cast<size_t>(size.QuadPart));
    } catch (...) {
        CloseHandle(h);
        error = "not enough memory to read the model";
        return false;
    }
    size_t done = 0;
    while (done < out.size()) {
        DWORD chunk = static_cast<DWORD>(std::min<size_t>(out.size() - done, 64u * 1024 * 1024));
        DWORD read = 0;
        if (!ReadFile(h, out.data() + done, chunk, &read, nullptr) || read == 0) {
            CloseHandle(h);
            error = "model file could not be read";
            return false;
        }
        done += read;
    }
    CloseHandle(h);
    return true;
}

bool DecodeBase64(const char* s, size_t len, std::vector<uint8_t>& out) {
    auto val = [](char c) -> int {
        if (c >= 'A' && c <= 'Z') return c - 'A';
        if (c >= 'a' && c <= 'z') return c - 'a' + 26;
        if (c >= '0' && c <= '9') return c - '0' + 52;
        if (c == '+' || c == '-') return 62;
        if (c == '/' || c == '_') return 63;
        return -1;
    };
    out.clear();
    out.reserve(len / 4 * 3);
    uint32_t buf = 0;
    int bits = 0;
    for (size_t i = 0; i < len; ++i) {
        char c = s[i];
        if (c == '=') break;
        int v = val(c);
        if (v < 0) {
            if (c == '\r' || c == '\n' || c == ' ') continue;
            return false;
        }
        buf = (buf << 6) | static_cast<uint32_t>(v);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out.push_back(static_cast<uint8_t>((buf >> bits) & 0xFF));
        }
    }
    return true;
}

bool IsCancelled(const std::atomic<bool>* cancel) {
    return cancel && cancel->load(std::memory_order_relaxed);
}

// ---------------------------------------------------------------------------
// Loader state
// ---------------------------------------------------------------------------
class Baker {
public:
    Baker(cgltf_data* data, const LoadLimits& limits, const std::atomic<bool>* cancel, Model& out)
        : m_data(data), m_limits(limits), m_cancel(cancel), m_out(out) {}

    bool Run(std::string& error);

private:
    struct GroupKey {
        uint32_t material;
        uint32_t variant;   // MF_TANGENTS | MF_VERTEX_COLOR present in the primitive
        bool operator<(const GroupKey& o) const {
            return material != o.material ? material < o.material : variant < o.variant;
        }
    };

    int ImageFor(const cgltf_texture_view& view, bool srgb);
    void ApplyTextureView(Material& mat, int slot, const cgltf_texture_view& view, bool srgb);
    uint32_t MaterialFor(const cgltf_material* m);
    bool BakePrimitive(const cgltf_node* node, const Mat4& nodeWorld, const cgltf_mesh* mesh,
                       const cgltf_primitive& prim, std::string& error);
    bool Traverse(const cgltf_node* node, const Mat4& parent, int depth, std::string& error);
    void Warn(const std::string& w) {
        if (m_warned.insert(w).second) {
            if (!m_out.warnings.empty()) m_out.warnings += "; ";
            m_out.warnings += w;
        }
    }

    cgltf_data* m_data;
    const LoadLimits& m_limits;
    const std::atomic<bool>* m_cancel;
    Model& m_out;

    std::map<std::pair<const cgltf_image*, bool>, int> m_imageCache;
    std::unordered_map<const cgltf_material*, uint32_t> m_materialCache;
    std::map<GroupKey, std::vector<uint32_t>> m_groups;
    std::map<GroupKey, uint32_t> m_groupFlags;
    std::set<std::string> m_warned;
    int m_defaultMaterial = -1;
};

int Baker::ImageFor(const cgltf_texture_view& view, bool srgb) {
    const cgltf_texture* tex = view.texture;
    if (!tex) return -1;
    const cgltf_image* img = tex->image ? tex->image : (tex->has_webp ? tex->webp_image : nullptr);
    if (!img) {
        if (tex->has_basisu) Warn("KTX2/Basis textures are not supported and were skipped");
        return -1;
    }

    auto key = std::make_pair(img, srgb);
    auto it = m_imageCache.find(key);
    if (it != m_imageCache.end()) return it->second;

    const uint8_t* bytes = nullptr;
    size_t size = 0;
    std::vector<uint8_t> decoded;
    if (img->buffer_view && img->buffer_view->buffer && img->buffer_view->buffer->data) {
        bytes = static_cast<const uint8_t*>(img->buffer_view->buffer->data) + img->buffer_view->offset;
        size = img->buffer_view->size;
    } else if (img->uri && std::strncmp(img->uri, "data:", 5) == 0) {
        const char* comma = std::strchr(img->uri, ',');
        if (comma && std::strstr(img->uri, ";base64") && std::strstr(img->uri, ";base64") < comma &&
            DecodeBase64(comma + 1, std::strlen(comma + 1), decoded)) {
            bytes = decoded.data();
            size = decoded.size();
        }
    } else if (img->uri) {
        Warn("textures stored in external files were skipped (export as a single .glb)");
    }

    int index = -1;
    if (bytes && size) {
        Image image;
        std::string err;
        if (DecodeImageMemory(bytes, size, m_limits.maxTextureSize, srgb, true, image, err)) {
            index = static_cast<int>(m_out.images.size());
            m_out.images.push_back(std::move(image));
        } else {
            Warn("a texture could not be decoded (" + err + ")");
        }
    }
    m_imageCache[key] = index;
    return index;
}

void Baker::ApplyTextureView(Material& mat, int slot, const cgltf_texture_view& view, bool srgb) {
    int img = ImageFor(view, srgb);
    if (img < 0) return;
    mat.texture[slot] = img;

    int texcoord = view.texcoord;
    if (view.has_transform) {
        const cgltf_texture_transform& t = view.transform;
        if (t.has_texcoord) texcoord = t.texcoord;
        const float c = std::cos(t.rotation), s = std::sin(t.rotation);
        // matrix = translation * rotation * scale (KHR_texture_transform spec;
        // rotation is counter-clockwise in UV space, whose v axis points down).
        // Identical to three.js GLTFLoader's spec override, which the preview uses.
        float* u = mat.uv[slot];
        u[0] =  c * t.scale[0]; u[1] = s * t.scale[1]; u[2] = t.offset[0];
        u[3] = -s * t.scale[0]; u[4] = c * t.scale[1]; u[5] = t.offset[1];
    }
    if (texcoord == 1) mat.texCoordMask |= (1u << slot);
    else if (texcoord > 1) Warn("TEXCOORD_2+ is not supported; TEXCOORD_0 was used");
}

uint32_t Baker::MaterialFor(const cgltf_material* m) {
    if (!m) {
        if (m_defaultMaterial < 0) {
            m_defaultMaterial = static_cast<int>(m_out.materials.size());
            m_out.materials.emplace_back();   // glTF default material
        }
        return static_cast<uint32_t>(m_defaultMaterial);
    }
    auto it = m_materialCache.find(m);
    if (it != m_materialCache.end()) return it->second;

    Material mat;
    if (m->has_pbr_metallic_roughness) {
        const auto& p = m->pbr_metallic_roughness;
        std::memcpy(mat.baseColor, p.base_color_factor, sizeof(mat.baseColor));
        mat.metallic = p.metallic_factor;
        mat.roughness = p.roughness_factor;
        ApplyTextureView(mat, SLOT_BASE, p.base_color_texture, true);
        ApplyTextureView(mat, SLOT_MR, p.metallic_roughness_texture, false);
    } else if (m->has_pbr_specular_glossiness) {
        // Legacy spec-gloss workflow: approximate with a dielectric.
        const auto& p = m->pbr_specular_glossiness;
        std::memcpy(mat.baseColor, p.diffuse_factor, sizeof(mat.baseColor));
        mat.metallic = 0.0f;
        mat.roughness = std::clamp(1.0f - p.glossiness_factor, 0.0f, 1.0f);
        ApplyTextureView(mat, SLOT_BASE, p.diffuse_texture, true);
    }
    // else: glTF defaults (white, metallic 1, roughness 1) from Material{}.

    mat.normalScale = m->normal_texture.scale;
    ApplyTextureView(mat, SLOT_NORMAL, m->normal_texture, false);
    mat.occlusionStrength = m->occlusion_texture.scale;
    ApplyTextureView(mat, SLOT_OCCLUSION, m->occlusion_texture, false);
    ApplyTextureView(mat, SLOT_EMISSIVE, m->emissive_texture, true);

    float emissiveStrength = m->has_emissive_strength ? m->emissive_strength.emissive_strength : 1.0f;
    for (int i = 0; i < 3; ++i) mat.emissive[i] = m->emissive_factor[i] * emissiveStrength;

    if (m->has_clearcoat) {
        mat.clearcoat = std::clamp(m->clearcoat.clearcoat_factor, 0.0f, 1.0f);
        mat.clearcoatRoughness = std::clamp(m->clearcoat.clearcoat_roughness_factor, 0.0f, 1.0f);
    }
    if (m->has_transmission) mat.transmission = std::clamp(m->transmission.transmission_factor, 0.0f, 1.0f);
    if (m->has_specular) {
        mat.specularFactor = std::max(0.0f, m->specular.specular_factor);
        std::memcpy(mat.specularColor, m->specular.specular_color_factor, sizeof(mat.specularColor));
    }
    if (m->has_ior) mat.ior = std::clamp(m->ior.ior, 1.0f, 5.0f);
    if (m->unlit) mat.flags |= MF_UNLIT;
    if (m->double_sided) mat.flags |= MF_DOUBLE_SIDED;

    switch (m->alpha_mode) {
    case cgltf_alpha_mode_mask:  mat.alphaMode = ALPHA_MASK; break;
    case cgltf_alpha_mode_blend: mat.alphaMode = ALPHA_BLEND; break;
    default:                     mat.alphaMode = ALPHA_OPAQUE; break;
    }
    // Transmissive surfaces are composited with the blend path.
    if (mat.transmission > 0.0f) mat.alphaMode = ALPHA_BLEND;
    mat.alphaCutoff = m->alpha_cutoff;

    if (mat.texture[SLOT_BASE] >= 0) mat.flags |= MF_BASE_TEX;
    if (mat.texture[SLOT_MR] >= 0) mat.flags |= MF_MR_TEX;
    if (mat.texture[SLOT_NORMAL] >= 0) mat.flags |= MF_NORMAL_TEX;
    if (mat.texture[SLOT_OCCLUSION] >= 0) mat.flags |= MF_OCCLUSION_TEX;
    if (mat.texture[SLOT_EMISSIVE] >= 0) mat.flags |= MF_EMISSIVE_TEX;

    uint32_t index = static_cast<uint32_t>(m_out.materials.size());
    m_out.materials.push_back(mat);
    m_materialCache[m] = index;
    return index;
}

const cgltf_accessor* FindAttr(const cgltf_attribute* attrs, size_t count, cgltf_attribute_type type, int index) {
    for (size_t i = 0; i < count; ++i)
        if (attrs[i].type == type && attrs[i].index == index) return attrs[i].data;
    return nullptr;
}

bool Unpack(const cgltf_accessor* a, size_t components, size_t count, std::vector<float>& out) {
    if (!a || a->count != count) return false;
    const size_t n = cgltf_num_components(a->type);
    if (n != components) return false;
    out.resize(count * components);
    return cgltf_accessor_unpack_floats(a, out.data(), out.size()) == out.size();
}

bool Baker::BakePrimitive(const cgltf_node* node, const Mat4& nodeWorld, const cgltf_mesh* mesh,
                          const cgltf_primitive& prim, std::string& error) {
    if (prim.has_draco_mesh_compression) {
        error = "this model uses Draco mesh compression, which Graffiti cannot read. Re-export it without compression";
        return false;
    }
    if (prim.type != cgltf_primitive_type_triangles && prim.type != cgltf_primitive_type_triangle_strip &&
        prim.type != cgltf_primitive_type_triangle_fan) {
        Warn("point and line primitives are not drawn");
        return true;
    }

    const cgltf_accessor* posA = FindAttr(prim.attributes, prim.attributes_count, cgltf_attribute_type_position, 0);
    if (!posA || posA->count == 0) return true;
    const size_t n = posA->count;

    std::vector<float> pos, nrm, tan, uv0, uv1, col, joints, weights;
    if (!Unpack(posA, 3, n, pos)) { Warn("a primitive with unreadable positions was skipped"); return true; }
    const bool hasNormals = Unpack(FindAttr(prim.attributes, prim.attributes_count, cgltf_attribute_type_normal, 0), 3, n, nrm);
    const bool hasTangents = hasNormals && Unpack(FindAttr(prim.attributes, prim.attributes_count, cgltf_attribute_type_tangent, 0), 4, n, tan);
    const bool hasUv0 = Unpack(FindAttr(prim.attributes, prim.attributes_count, cgltf_attribute_type_texcoord, 0), 2, n, uv0);
    const bool hasUv1 = Unpack(FindAttr(prim.attributes, prim.attributes_count, cgltf_attribute_type_texcoord, 1), 2, n, uv1);
    bool hasColor = false;
    size_t colorComponents = 4;
    if (const cgltf_accessor* ca = FindAttr(prim.attributes, prim.attributes_count, cgltf_attribute_type_color, 0)) {
        colorComponents = cgltf_num_components(ca->type);
        hasColor = (colorComponents == 3 || colorComponents == 4) && Unpack(ca, colorComponents, n, col);
    }

    // ---- Morph targets (default weights) ----
    const float* morphWeights = node->weights_count ? node->weights : mesh->weights;
    const size_t morphCount = std::min<size_t>(prim.targets_count, node->weights_count ? node->weights_count : mesh->weights_count);
    std::vector<float> tmp;
    for (size_t t = 0; t < morphCount; ++t) {
        const float w = morphWeights[t];
        if (w == 0.0f || !std::isfinite(w)) continue;
        const cgltf_morph_target& target = prim.targets[t];
        if (Unpack(FindAttr(target.attributes, target.attributes_count, cgltf_attribute_type_position, 0), 3, n, tmp))
            for (size_t i = 0; i < pos.size(); ++i) pos[i] += w * tmp[i];
        if (hasNormals && Unpack(FindAttr(target.attributes, target.attributes_count, cgltf_attribute_type_normal, 0), 3, n, tmp))
            for (size_t i = 0; i < nrm.size(); ++i) nrm[i] += w * tmp[i];
        if (hasTangents && Unpack(FindAttr(target.attributes, target.attributes_count, cgltf_attribute_type_tangent, 0), 3, n, tmp))
            for (size_t i = 0; i < n; ++i) for (int c = 0; c < 3; ++c) tan[i * 4 + c] += w * tmp[i * 3 + c];
    }

    // ---- Skinning (rest pose) ----
    std::vector<Mat4> jointMatrices;
    const cgltf_skin* skin = node->skin;
    bool skinned = false;
    if (skin && skin->joints_count > 0 &&
        Unpack(FindAttr(prim.attributes, prim.attributes_count, cgltf_attribute_type_joints, 0), 4, n, joints) &&
        Unpack(FindAttr(prim.attributes, prim.attributes_count, cgltf_attribute_type_weights, 0), 4, n, weights)) {
        jointMatrices.resize(skin->joints_count);
        std::vector<float> ibm;
        const bool hasIbm = skin->inverse_bind_matrices &&
                            Unpack(skin->inverse_bind_matrices, 16, skin->joints_count, ibm);
        for (size_t j = 0; j < skin->joints_count; ++j) {
            Mat4 jw = Identity();
            if (skin->joints[j]) cgltf_node_transform_world(skin->joints[j], jw.m);
            Mat4 ib = Identity();
            if (hasIbm) std::memcpy(ib.m, &ibm[j * 16], sizeof(ib.m));
            jointMatrices[j] = Mul(jw, ib);
        }
        skinned = true;
    }

    // ---- Per-vertex transform ----
    const uint32_t base = static_cast<uint32_t>(m_out.vertices.size());
    std::vector<Vertex> verts(n);
    std::vector<uint8_t> mirrored(n, 0);
    float nodeNormal[9];
    NormalMatrix(nodeWorld, nodeNormal);
    const bool nodeMirrored = Det3(nodeWorld) < 0.0f;

    for (size_t i = 0; i < n; ++i) {
        Mat4 M = nodeWorld;
        const float* N3 = nodeNormal;
        float skinNormal[9];
        bool mir = nodeMirrored;
        if (skinned) {
            Mat4 acc{};
            float wsum = 0.0f;
            for (int k = 0; k < 4; ++k) {
                const float w = weights[i * 4 + k];
                const float jf = joints[i * 4 + k];
                if (!(w > 0.0f) || !(jf >= 0.0f)) continue;
                const size_t j = static_cast<size_t>(jf + 0.5f);
                if (j >= jointMatrices.size()) continue;
                AddScaled(acc, jointMatrices[j], w);
                wsum += w;
            }
            if (wsum > 1e-6f) {
                for (float& v : acc.m) v /= wsum;
                M = acc;
                NormalMatrix(M, skinNormal);
                N3 = skinNormal;
                mir = Det3(M) < 0.0f;
            }
        }

        Vertex& v = verts[i];
        XformPoint(M, &pos[i * 3], v.pos);
        if (!IsFinite3(v.pos)) { v.pos[0] = v.pos[1] = v.pos[2] = 0.0f; }

        if (hasNormals) {
            Xform3(N3, &nrm[i * 3], v.nrm);
            if (!Normalize(v.nrm)) { v.nrm[0] = 0; v.nrm[1] = 1; v.nrm[2] = 0; }
        }
        if (hasTangents) {
            XformDir(M, &tan[i * 4], v.tan);
            if (!Normalize(v.tan)) { v.tan[0] = 1; v.tan[1] = 0; v.tan[2] = 0; }
            const float w = tan[i * 4 + 3] < 0.0f ? -1.0f : 1.0f;
            v.tan[3] = mir ? -w : w;
        } else {
            v.tan[0] = 1; v.tan[1] = 0; v.tan[2] = 0; v.tan[3] = 1;
        }
        if (hasUv0) { v.uv0[0] = uv0[i * 2]; v.uv0[1] = uv0[i * 2 + 1]; }
        if (hasUv1) { v.uv1[0] = uv1[i * 2]; v.uv1[1] = uv1[i * 2 + 1]; }
        else if (hasUv0) { v.uv1[0] = v.uv0[0]; v.uv1[1] = v.uv0[1]; }
        if (hasColor) {
            for (size_t c = 0; c < 3; ++c) v.col[c] = ToUnorm16(col[i * colorComponents + c]);
            v.col[3] = colorComponents == 4 ? ToUnorm16(col[i * 4 + 3]) : 65535;
        } else {
            v.col[0] = v.col[1] = v.col[2] = v.col[3] = 65535;
        }
        mirrored[i] = mir ? 1 : 0;
    }

    // ---- Triangles ----
    std::vector<uint32_t> src;
    if (prim.indices) {
        if (prim.indices->is_sparse || !prim.indices->buffer_view) {
            Warn("a primitive with unsupported indices was skipped");
            return true;
        }
        src.resize(prim.indices->count);
        if (cgltf_accessor_unpack_indices(prim.indices, src.data(), sizeof(uint32_t), src.size()) != src.size()) {
            Warn("a primitive with unreadable indices was skipped");
            return true;
        }
    } else {
        src.resize(n);
        for (size_t i = 0; i < n; ++i) src[i] = static_cast<uint32_t>(i);
    }

    std::vector<uint32_t> tris;
    tris.reserve(src.size() < 3 ? 0 : (prim.type == cgltf_primitive_type_triangles ? src.size() : (src.size() - 2) * 3));
    auto emit = [&](uint32_t a, uint32_t b, uint32_t c) {
        if (a >= n || b >= n || c >= n) return;   // never trust index data
        if (mirrored[a]) std::swap(b, c);           // keep CCW front faces after mirroring
        tris.push_back(a); tris.push_back(b); tris.push_back(c);
    };
    if (prim.type == cgltf_primitive_type_triangles) {
        for (size_t i = 0; i + 2 < src.size(); i += 3) emit(src[i], src[i + 1], src[i + 2]);
    } else if (prim.type == cgltf_primitive_type_triangle_strip) {
        for (size_t i = 0; i + 2 < src.size(); ++i) {
            if (i & 1) emit(src[i + 1], src[i], src[i + 2]);
            else emit(src[i], src[i + 1], src[i + 2]);
        }
    } else {
        for (size_t i = 1; i + 1 < src.size(); ++i) emit(src[0], src[i], src[i + 1]);
    }
    if (tris.empty()) return true;

    // ---- Flat normals when the primitive has none (de-index) ----
    if (!hasNormals) {
        std::vector<Vertex> flat;
        flat.reserve(tris.size());
        for (size_t t = 0; t < tris.size(); t += 3) {
            Vertex a = verts[tris[t]], b = verts[tris[t + 1]], c = verts[tris[t + 2]];
            float e1[3] = { b.pos[0] - a.pos[0], b.pos[1] - a.pos[1], b.pos[2] - a.pos[2] };
            float e2[3] = { c.pos[0] - a.pos[0], c.pos[1] - a.pos[1], c.pos[2] - a.pos[2] };
            float fn[3] = { e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0] };
            if (!Normalize(fn)) { fn[0] = 0; fn[1] = 1; fn[2] = 0; }
            for (Vertex* v : { &a, &b, &c }) { std::memcpy(v->nrm, fn, sizeof(fn)); flat.push_back(*v); }
        }
        verts.swap(flat);
        for (size_t i = 0; i < tris.size(); ++i) tris[i] = static_cast<uint32_t>(i);
    }

    if (m_out.vertices.size() + verts.size() > m_limits.maxVertices) {
        error = "model is too detailed (more than 8 million vertices)";
        return false;
    }

    const uint32_t material = MaterialFor(prim.material);
    uint32_t variant = 0;
    if (hasTangents) variant |= MF_TANGENTS;
    if (hasColor) variant |= MF_VERTEX_COLOR;
    GroupKey key{ material, variant };
    auto& list = m_groups[key];
    if (list.size() + tris.size() > m_limits.maxIndices) {
        error = "model is too detailed (too many triangles)";
        return false;
    }
    list.reserve(list.size() + tris.size());
    for (uint32_t idx : tris) list.push_back(base + idx);
    m_out.vertices.insert(m_out.vertices.end(), verts.begin(), verts.end());
    return true;
}

bool Baker::Traverse(const cgltf_node* node, const Mat4& parent, int depth, std::string& error) {
    if (depth > 256) { error = "node hierarchy is too deep"; return false; }
    if (IsCancelled(m_cancel)) { error = "cancelled"; return false; }

    Mat4 local;
    cgltf_node_transform_local(node, local.m);
    const Mat4 world = Mul(parent, local);

    if (node->mesh) {
        for (size_t p = 0; p < node->mesh->primitives_count; ++p) {
            if (!BakePrimitive(node, world, node->mesh, node->mesh->primitives[p], error)) return false;
            if (IsCancelled(m_cancel)) { error = "cancelled"; return false; }
        }
    }
    for (size_t c = 0; c < node->children_count; ++c) {
        if (node->children[c] && !Traverse(node->children[c], world, depth + 1, error)) return false;
    }
    return true;
}

bool Baker::Run(std::string& error) {
    const Mat4 root = Identity();
    const cgltf_scene* scene = m_data->scene ? m_data->scene : (m_data->scenes_count ? &m_data->scenes[0] : nullptr);
    if (scene) {
        for (size_t i = 0; i < scene->nodes_count; ++i)
            if (scene->nodes[i] && !Traverse(scene->nodes[i], root, 0, error)) return false;
    } else {
        for (size_t i = 0; i < m_data->nodes_count; ++i)
            if (!m_data->nodes[i].parent && !Traverse(&m_data->nodes[i], root, 0, error)) return false;
    }
    if (m_out.vertices.empty() || m_groups.empty()) {
        error = "the model contains no visible triangles";
        return false;
    }

    // Bounds over every baked vertex (the preview uses the same rule).
    float mn[3] = { FLT_MAX, FLT_MAX, FLT_MAX }, mx[3] = { -FLT_MAX, -FLT_MAX, -FLT_MAX };
    for (const Vertex& v : m_out.vertices)
        for (int c = 0; c < 3; ++c) { mn[c] = std::min(mn[c], v.pos[c]); mx[c] = std::max(mx[c], v.pos[c]); }
    std::memcpy(m_out.boundsMin, mn, sizeof(mn));
    std::memcpy(m_out.boundsMax, mx, sizeof(mx));

    // Flatten groups into one index buffer.
    size_t total = 0;
    for (auto& g : m_groups) total += g.second.size();
    m_out.indices.reserve(total);
    for (auto& g : m_groups) {
        DrawGroup dg;
        dg.material = g.first.material;
        dg.indexStart = static_cast<uint32_t>(m_out.indices.size());
        dg.indexCount = static_cast<uint32_t>(g.second.size());
        float gmn[3] = { FLT_MAX, FLT_MAX, FLT_MAX }, gmx[3] = { -FLT_MAX, -FLT_MAX, -FLT_MAX };
        for (uint32_t idx : g.second) {
            const float* p = m_out.vertices[idx].pos;
            for (int c = 0; c < 3; ++c) { gmn[c] = std::min(gmn[c], p[c]); gmx[c] = std::max(gmx[c], p[c]); }
        }
        for (int c = 0; c < 3; ++c) dg.center[c] = 0.5f * (gmn[c] + gmx[c]);
        m_out.indices.insert(m_out.indices.end(), g.second.begin(), g.second.end());
        // Group variant flags live on a per-group copy of the material.
        if (g.first.variant) {
            Material variantMat = m_out.materials[dg.material];
            variantMat.flags |= g.first.variant;
            dg.material = static_cast<uint32_t>(m_out.materials.size());
            m_out.materials.push_back(variantMat);
        }
        m_out.groups.push_back(dg);
        std::vector<uint32_t>().swap(g.second);   // release as we go
    }
    return true;
}

bool CheckRequiredExtensions(const cgltf_data* data, std::string& error) {
    static const char* kSupported[] = {
        "KHR_materials_clearcoat", "KHR_materials_transmission", "KHR_materials_specular",
        "KHR_materials_ior", "KHR_materials_emissive_strength", "KHR_materials_unlit",
        "KHR_materials_pbrSpecularGlossiness", "KHR_materials_volume", "KHR_materials_sheen",
        "KHR_materials_iridescence", "KHR_materials_anisotropy", "KHR_materials_dispersion",
        "KHR_texture_transform", "KHR_mesh_quantization", "EXT_texture_webp",
        "KHR_materials_variants", "KHR_lights_punctual", "KHR_animation_pointer",
    };
    for (size_t i = 0; i < data->extensions_required_count; ++i) {
        const char* ext = data->extensions_required[i];
        if (!ext) continue;
        if (std::strcmp(ext, "KHR_draco_mesh_compression") == 0) {
            error = "this model uses Draco mesh compression, which Graffiti cannot read. Re-export it without compression";
            return false;
        }
        if (std::strcmp(ext, "EXT_meshopt_compression") == 0 || std::strcmp(ext, "KHR_meshopt_compression") == 0) {
            error = "this model uses meshopt compression, which Graffiti cannot read. Re-export it without compression";
            return false;
        }
        if (std::strcmp(ext, "KHR_texture_basisu") == 0) {
            error = "this model uses KTX2/Basis textures, which Graffiti cannot read. Re-export it with PNG or JPEG textures";
            return false;
        }
        bool ok = false;
        for (const char* s : kSupported) if (std::strcmp(ext, s) == 0) { ok = true; break; }
        if (!ok) {
            error = std::string("this model requires an unsupported glTF extension (") + ext + ")";
            return false;
        }
    }
    return true;
}

} // namespace

bool LoadGlb(const std::wstring& path, const LoadLimits& limits, const std::atomic<bool>* cancel,
             Model& out, std::string& error) {
    out = Model{};
    std::vector<uint8_t> file;
    if (!ReadWholeFile(path, limits.maxFileBytes, file, error)) return false;
    if (std::memcmp(file.data(), "glTF", 4) != 0) {
        error = "only binary glTF (.glb) files are supported";
        return false;
    }
    if (IsCancelled(cancel)) { error = "cancelled"; return false; }

    cgltf_options options{};
    options.type = cgltf_file_type_glb;
    cgltf_data* raw = nullptr;
    if (cgltf_parse(&options, file.data(), file.size(), &raw) != cgltf_result_success || !raw) {
        error = "the file is not a valid glTF binary";
        return false;
    }
    std::unique_ptr<cgltf_data, CgltfDeleter> data(raw);

    if (!CheckRequiredExtensions(data.get(), error)) return false;

    for (size_t i = 0; i < data->buffers_count; ++i) {
        const char* uri = data->buffers[i].uri;
        if (uri && std::strncmp(uri, "data:", 5) != 0) {
            error = "the model references external .bin files; export it as a single .glb";
            return false;
        }
    }
    if (cgltf_load_buffers(&options, data.get(), nullptr) != cgltf_result_success) {
        error = "the model's binary data is truncated or corrupted";
        return false;
    }
    const cgltf_result valid = cgltf_validate(data.get());
    if (valid != cgltf_result_success) {
        error = "the model failed validation (corrupted or non-conforming file)";
        return false;
    }

    try {
        Baker baker(data.get(), limits, cancel, out);
        if (!baker.Run(error)) {
            out = Model{};
            return false;
        }
    } catch (const std::bad_alloc&) {
        out = Model{};
        error = "not enough memory to load the model";
        return false;
    }
    return true;
}

} // namespace m3d
