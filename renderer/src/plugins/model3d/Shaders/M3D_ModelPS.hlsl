// M3D_ModelPS.hlsl — glTF material evaluation. Mirrored in ui/src/model3d/shading.glsl.ts.
#include "M3D_Shading.hlsli"

cbuffer CBFrame : register(b0) {
    float4x4 gWorld;
    float4x4 gViewProj;
    float4x4 gNormalMatrix;
    float4   gCameraPos;
    float4   gKeyLightDir;
    float4   gKeyLightColor;
    float4   gParams;          // x: exposure, y: environment intensity
};

// Material flag bits (keep in sync with GltfModel.h and the GLSL port).
#define MF_BASE_TEX      0x001
#define MF_MR_TEX        0x002
#define MF_NORMAL_TEX    0x004
#define MF_OCCLUSION_TEX 0x008
#define MF_EMISSIVE_TEX  0x010
#define MF_TANGENTS      0x020
#define MF_VERTEX_COLOR  0x040
#define MF_DOUBLE_SIDED  0x080
#define MF_UNLIT         0x100

#define ALPHA_OPAQUE 0
#define ALPHA_MASK   1
#define ALPHA_BLEND  2

cbuffer CBMaterial : register(b1) {
    float4 gBaseColor;
    float4 gEmissive;          // rgb (already multiplied by emissive strength)
    float4 gSpecular;          // rgb: specular colour factor, w: specular factor
    float4 gPbr;               // x: metallic, y: roughness, z: normal scale, w: occlusion strength
    float4 gPbr2;              // x: alpha cutoff, y: clearcoat, z: clearcoat roughness, w: transmission
    float4 gPbr3;              // x: ior
    uint4  gFlags;             // x: flags, y: alpha mode, z: texcoord mask (bit per slot)
    float4 gUv[10];            // two rows per texture slot (2x3 affine)
};

Texture2D tBase      : register(t0);
Texture2D tMR        : register(t1);
Texture2D tNormal    : register(t2);
Texture2D tOcclusion : register(t3);
Texture2D tEmissive  : register(t4);
SamplerState sLinear : register(s0);

struct PSIn {
    float4 pos  : SV_POSITION;
    float3 wpos : TEXCOORD0;
    float3 nrm  : TEXCOORD1;
    float4 tan  : TEXCOORD2;
    float4 uv   : TEXCOORD3;
    float4 col  : COLOR0;
};

float2 slotUv(uint slot, float4 uv) {
    float2 t = ((gFlags.z >> slot) & 1u) ? uv.zw : uv.xy;
    float4 r0 = gUv[slot * 2];
    float4 r1 = gUv[slot * 2 + 1];
    return float2(dot(r0.xyz, float3(t, 1.0)), dot(r1.xyz, float3(t, 1.0)));
}

float4 main(PSIn i, bool frontFace : SV_IsFrontFace) : SV_TARGET {
    uint flags = gFlags.x;
    uint alphaMode = gFlags.y;

    // ---- Base colour / alpha ----
    float4 base = gBaseColor;
    if (flags & MF_VERTEX_COLOR) base *= i.col;
    if (flags & MF_BASE_TEX) base *= tBase.Sample(sLinear, slotUv(0, i.uv));
    float alpha = base.a;
    if (alphaMode == ALPHA_MASK && alpha < gPbr2.x) discard;
    if (alphaMode != ALPHA_BLEND) alpha = 1.0;

    float exposure = gParams.x;
    if (flags & MF_UNLIT) {
        float3 c = LinearToSRGB(NeutralToneMapping(base.rgb * exposure));
        return float4(c * alpha, alpha);
    }

    // ---- Geometry ----
    // Back faces of double-sided materials see the whole perturbed normal
    // mirrored, so the tangent frame is built from the unflipped normal n0.
    float faceSign = frontFace ? 1.0 : -1.0;
    float3 n0 = normalize(i.nrm);
    float3 geomN = n0 * faceSign;
    float3 V = normalize(gCameraPos.xyz - i.wpos);

    float3 N = geomN;
    if (flags & MF_NORMAL_TEX) {
        float2 nuv = slotUv(2, i.uv);
        float3 m = tNormal.Sample(sLinear, nuv).xyz * 2.0 - 1.0;
        m.xy *= gPbr.z;
        float3 T, B;
        if (flags & MF_TANGENTS) {
            float3 t0 = i.tan.xyz - n0 * dot(n0, i.tan.xyz);
            T = dot(t0, t0) > 1e-20 ? normalize(t0) : float3(0.0, 0.0, 0.0);
            B = cross(n0, T) * (i.tan.w < 0.0 ? -1.0 : 1.0);
        } else {
            // Screen-space tangent frame. glTF's V axis points down the image, so
            // the bitangent follows decreasing v. Solved exactly (invariant to the
            // sign convention of the screen-space derivatives).
            float3 dp1 = ddx(i.wpos);
            float3 dp2 = ddy(i.wpos);
            float2 duv1 = ddx(nuv);
            float2 duv2 = ddy(nuv);
            duv1.y = -duv1.y;
            duv2.y = -duv2.y;
            float det = duv1.x * duv2.y - duv1.y * duv2.x;
            float s = abs(det) > 1e-12 ? 1.0 / det : 0.0;
            T = (dp1 * duv2.y - dp2 * duv1.y) * s;
            B = (dp2 * duv1.x - dp1 * duv2.x) * s;
            T -= n0 * dot(n0, T);
            B -= n0 * dot(n0, B);
            float lt = dot(T, T);
            float lb = dot(B, B);
            T = lt > 1e-20 ? T * rsqrt(lt) : float3(0.0, 0.0, 0.0);
            B = lb > 1e-20 ? B * rsqrt(lb) : float3(0.0, 0.0, 0.0);
        }
        float3 pn = T * m.x + B * m.y + n0 * m.z;
        N = dot(pn, pn) > 1e-12 ? normalize(pn) * faceSign : geomN;
    }

    // ---- Material ----
    float metallic = gPbr.x;
    float roughness = gPbr.y;
    if (flags & MF_MR_TEX) {
        float4 mr = tMR.Sample(sLinear, slotUv(1, i.uv));
        roughness *= mr.g;
        metallic *= mr.b;
    }
    metallic = saturate(metallic);
    float3 dxy = max(abs(ddx(geomN)), abs(ddy(geomN)));
    float geometryRoughness = max(max(dxy.x, dxy.y), dxy.z);
    roughness = min(max(roughness, 0.0525) + geometryRoughness, 1.0);

    float ior = gPbr3.x;
    float specularFactor = gSpecular.w;
    float3 dielectricF0 = min(pow2((ior - 1.0) / (ior + 1.0)) * gSpecular.rgb, 1.0) * specularFactor;
    float3 diffuseColor = base.rgb * (1.0 - metallic);
    float3 f0 = lerp(dielectricF0, base.rgb, metallic);
    float f90 = lerp(specularFactor, 1.0, metallic);

    float ao = 1.0;
    if (flags & MF_OCCLUSION_TEX) {
        ao = (tOcclusion.Sample(sLinear, slotUv(3, i.uv)).r - 1.0) * gPbr.w + 1.0;
    }

    float envIntensity = gParams.y;
    float dotNV = saturate(dot(N, V));
    dotNV = max(dotNV, 1e-4);

    // ---- Direct key light ----
    float3 L = gKeyLightDir.xyz;
    float3 lightColor = gKeyLightColor.rgb * gKeyLightDir.w;
    float dotNL = saturate(dot(N, L));
    float3 irradiance = dotNL * lightColor;
    float3 directSpecular = irradiance * BRDF_GGX(L, V, N, f0, f90, roughness);
    float3 Fdirect = F_Schlick(f0, f90, saturate(dot(V, normalize(L + V))));
    float3 directDiffuse = irradiance * diffuseColor * RECIPROCAL_PI * (1.0 - Fdirect);

    // ---- Image based (analytic studio environment) ----
    float3 R = reflect(-V, N);
    R = normalize(lerp(R, N, pow2(pow2(roughness))));
    float3 radiance = envSpecular(R, roughness) * envIntensity;
    float3 cosineIrradiance = envIrradiance(N) * envIntensity * RECIPROCAL_PI;

    float2 fab = DFGApprox(dotNV, roughness);
    float3 FssEss = f0 * fab.x + f90 * fab.y;
    float Ess = fab.x + fab.y;
    float Ems = 1.0 - Ess;
    float3 Favg = f0 + (1.0 - f0) * 0.047619;
    float3 Fms = FssEss * Favg / (1.0 - Ems * Favg);
    float specOcclusion = saturate(pow(abs(dotNV + ao), exp2(-16.0 * roughness - 1.0)) - 1.0 + ao);

    float3 indirectSpecular = (radiance * FssEss + Fms * Ems * cosineIrradiance) * specOcclusion;
    float3 indirectDiffuse = diffuseColor * (1.0 - (FssEss + Fms * Ems)) * cosineIrradiance * ao;

    float3 diffusePart = directDiffuse + indirectDiffuse;
    float3 specularPart = directSpecular + indirectSpecular;

    // ---- Clearcoat (uses the geometric normal, as glTF does without a clearcoat normal map) ----
    float clearcoat = gPbr2.y;
    if (clearcoat > 0.0) {
        float ccRough = min(max(gPbr2.z, 0.0525) + geometryRoughness, 1.0);
        float ccNV = max(saturate(dot(geomN, V)), 1e-4);
        float ccNL = saturate(dot(geomN, L));
        float3 ccDirect = ccNL * lightColor * BRDF_GGX(L, V, geomN, 0.04.xxx, 1.0, ccRough);
        float3 ccR = normalize(lerp(reflect(-V, geomN), geomN, pow2(pow2(ccRough))));
        float2 ccFab = DFGApprox(ccNV, ccRough);
        float3 ccIndirect = envSpecular(ccR, ccRough) * envIntensity * (0.04 * ccFab.x + ccFab.y);
        float3 Fcc = F_Schlick(0.04.xxx, 1.0, ccNV);
        float atten = 1.0 - clearcoat * Fcc.x;
        diffusePart *= atten;
        specularPart = specularPart * atten + (ccDirect + ccIndirect) * clearcoat;
    }

    float3 emissive = gEmissive.rgb;
    if (flags & MF_EMISSIVE_TEX) emissive *= tEmissive.Sample(sLinear, slotUv(4, i.uv)).rgb;

    // ---- Transparency ----
    // Transmission is approximated as alpha blending that keeps specular
    // reflections, so glass stays readable without a refraction pass.
    float transmission = gPbr2.w;
    float3 color;
    float outAlpha = alpha;
    if (transmission > 0.0) {
        float a = alpha * (1.0 - transmission);
        float3 lit = (diffusePart + emissive) * a + specularPart;
        float lum = dot(specularPart, float3(0.2126, 0.7152, 0.0722));
        outAlpha = saturate(a + lum);
        color = lit / max(outAlpha, 1e-4);
    } else {
        color = diffusePart + specularPart + emissive;
    }

    float3 encoded = LinearToSRGB(NeutralToneMapping(color * exposure));
    return float4(encoded * outAlpha, outAlpha);
}
