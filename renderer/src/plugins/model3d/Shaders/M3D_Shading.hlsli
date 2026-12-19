// M3D_Shading.hlsli — Graffiti 3D wallpaper shading model.
//
// PARITY CONTRACT: ui/src/model3d/shading.glsl.ts is a line-for-line GLSL port
// of this file. The in-app preview and the desktop wallpaper must produce the
// same colours, so any change here MUST be mirrored there (and vice versa).
//
// Model: glTF metallic-roughness (+ KHR_materials_specular / ior / clearcoat /
// emissive_strength), lit by an analytic "studio" environment (a sky gradient
// plus four spherical-Gaussian softboxes) and one directional key light.
// Output: exposure -> Khronos PBR Neutral tone mapping -> sRGB transfer.

#ifndef M3D_SHADING_HLSLI
#define M3D_SHADING_HLSLI

static const float PI = 3.14159265359;
static const float RECIPROCAL_PI = 0.31830988618;

// ---------------------------------------------------------------------------
// Studio environment
// ---------------------------------------------------------------------------
static const float3 ENV_SKY     = float3(0.62, 0.64, 0.68);
static const float3 ENV_HORIZON = float3(0.42, 0.41, 0.40);
static const float3 ENV_GROUND  = float3(0.08, 0.075, 0.07);

// Zonal-harmonic irradiance of envGradient (generated offline by projecting the
// gradient onto SH bands 0..2). E(n) = A + B*n.y + C*(3*n.y^2 - 1).
static const float3 ENV_SH_A = float3(1.172863, 1.178099, 1.204279);
static const float3 ENV_SH_B = float3(0.678585, 0.710001, 0.766550);
static const float3 ENV_SH_C = float3(-0.013090, -0.009818, -0.004675);

static const int ENV_LOBE_COUNT = 4;
static const float3 ENV_LOBE_DIR[4] = {
    float3(-0.5998, 0.6762, 0.4271),   // key softbox, upper left front
    float3( 0.8517, 0.2662, 0.4515),   // fill, right
    float3( 0.1520, 0.4560, -0.8770),  // rim, behind
    float3( 0.0000, 1.0000, 0.0000)    // overhead
};
static const float ENV_LOBE_SHARPNESS[4] = { 24.0, 14.0, 16.0, 8.0 };
static const float3 ENV_LOBE_RADIANCE[4] = {
    float3(7.00, 6.79, 6.44),
    float3(2.02, 2.11, 2.20),
    float3(4.00, 4.00, 4.00),
    float3(1.60, 1.60, 1.60)
};

float3 envGradient(float3 d) {
    float y = clamp(d.y, -1.0, 1.0);
    if (y >= 0.0) return lerp(ENV_HORIZON, ENV_SKY, sqrt(y));
    return lerp(ENV_HORIZON, ENV_GROUND, sqrt(-y));
}

float3 envGradientIrradiance(float3 n) {
    float y = n.y;
    return max(ENV_SH_A + ENV_SH_B * y + ENV_SH_C * (3.0 * y * y - 1.0), 0.0);
}

float sgIntegral(float sharpness) {
    return 2.0 * PI * (1.0 - exp(-2.0 * sharpness)) / sharpness;
}

// Cosine-weighted integral of a unit-amplitude SG (Hill's fitted approximation).
float sgIrradiance(float3 n, float3 axis, float sharpness) {
    float muDotN = dot(axis, n);
    const float c0 = 0.36;
    const float c1 = 1.0 / (4.0 * c0);
    float eml = exp(-sharpness);
    float em2l = eml * eml;
    float rl = 1.0 / sharpness;
    float scale = 1.0 + 2.0 * em2l - rl;
    float bias = (eml - em2l) * rl - em2l;
    float x = sqrt(1.0 - scale);
    float x0 = c0 * muDotN;
    float x1 = c1 * x;
    float nn = x0 + x1;
    float y = (abs(x0) <= x1) ? nn * nn / x : saturate(muDotN);
    return (scale * y + bias) * sgIntegral(sharpness);
}

// Integral of a unit-amplitude SG (axis p, sharpness lam) against a normalised
// SG kernel centred on R with sharpness lamR. Exact for SG x SG; the exponent is
// rearranged so that very sharp kernels stay numerically stable in fp32.
float sgConvolve(float3 R, float3 p, float lam, float lamR) {
    float d = dot(p, R);
    float lm = sqrt(max(lam * lam + lamR * lamR + 2.0 * lam * lamR * d, 1e-8));
    float expo = (lam * lam + 2.0 * lam * lamR * d) / (lm + lamR) - lam;
    float ratio = (1.0 - exp(-2.0 * lm)) / (1.0 - exp(-2.0 * lamR)) * (lamR / lm);
    return exp(expo) * ratio;
}

float3 envIrradiance(float3 n) {
    float3 e = envGradientIrradiance(n);
    [unroll] for (int i = 0; i < ENV_LOBE_COUNT; ++i) {
        e += ENV_LOBE_RADIANCE[i] * sgIrradiance(n, ENV_LOBE_DIR[i], ENV_LOBE_SHARPNESS[i]);
    }
    return e;
}

// Pre-filtered specular radiance for reflection vector R and perceptual roughness.
float3 envSpecular(float3 R, float roughness) {
    float a = roughness * roughness;
    float lamR = min(0.5 / max(a * a, 1e-6), 8192.0);
    float w = roughness * roughness * (3.0 - 2.0 * roughness);
    float3 s = lerp(envGradient(R), envGradientIrradiance(R) * RECIPROCAL_PI, w);
    [unroll] for (int i = 0; i < ENV_LOBE_COUNT; ++i) {
        s += ENV_LOBE_RADIANCE[i] * sgConvolve(R, ENV_LOBE_DIR[i], ENV_LOBE_SHARPNESS[i], lamR);
    }
    return s;
}

// ---------------------------------------------------------------------------
// BRDF
// ---------------------------------------------------------------------------
float pow2(float x) { return x * x; }

float3 F_Schlick(float3 f0, float f90, float dotVH) {
    float fresnel = exp2((-5.55473 * dotVH - 6.98316) * dotVH);
    return f0 * (1.0 - fresnel) + f90 * fresnel;
}

float V_GGX_SmithCorrelated(float alpha, float dotNL, float dotNV) {
    float a2 = pow2(alpha);
    float gv = dotNL * sqrt(a2 + (1.0 - a2) * pow2(dotNV));
    float gl = dotNV * sqrt(a2 + (1.0 - a2) * pow2(dotNL));
    return 0.5 / max(gv + gl, 1e-6);
}

float D_GGX(float alpha, float dotNH) {
    float a2 = pow2(alpha);
    float denom = pow2(dotNH) * (a2 - 1.0) + 1.0;
    return RECIPROCAL_PI * a2 / pow2(denom);
}

float3 BRDF_GGX(float3 L, float3 V, float3 N, float3 f0, float f90, float roughness) {
    float alpha = pow2(roughness);
    float3 H = normalize(L + V);
    float dotNL = saturate(dot(N, L));
    float dotNV = saturate(dot(N, V));
    float dotNH = saturate(dot(N, H));
    float dotVH = saturate(dot(V, H));
    float3 F = F_Schlick(f0, f90, dotVH);
    return F * (V_GGX_SmithCorrelated(alpha, dotNL, dotNV) * D_GGX(alpha, dotNH));
}

// Karis' analytic approximation of the split-sum DFG terms.
float2 DFGApprox(float dotNV, float roughness) {
    const float4 c0 = float4(-1.0, -0.0275, -0.572, 0.022);
    const float4 c1 = float4(1.0, 0.0425, 1.04, -0.04);
    float4 r = roughness * c0 + c1;
    float a004 = min(r.x * r.x, exp2(-9.28 * dotNV)) * r.x + r.y;
    return float2(-1.04, 1.04) * a004 + r.zw;
}

// ---------------------------------------------------------------------------
// Tone mapping / output
// ---------------------------------------------------------------------------
float3 NeutralToneMapping(float3 color) {
    const float StartCompression = 0.8 - 0.04;
    const float Desaturation = 0.15;
    float x = min(color.r, min(color.g, color.b));
    float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
    color -= offset;
    float peak = max(color.r, max(color.g, color.b));
    if (peak < StartCompression) return color;
    float d = 1.0 - StartCompression;
    float newPeak = 1.0 - d * d / (peak + d - StartCompression);
    color *= newPeak / peak;
    float g = 1.0 - 1.0 / (Desaturation * (peak - newPeak) + 1.0);
    return lerp(color, newPeak.xxx, g);
}

float3 LinearToSRGB(float3 v) {
    v = saturate(v);
    float3 lo = v * 12.92;
    float3 hi = pow(v, 0.41666) * 1.055 - 0.055;
    return float3(v.r <= 0.0031308 ? lo.r : hi.r,
                  v.g <= 0.0031308 ? lo.g : hi.g,
                  v.b <= 0.0031308 ? lo.b : hi.b);
}

#endif
