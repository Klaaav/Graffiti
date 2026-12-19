// GLSL ES 3.00 port of renderer/src/plugins/model3d/Shaders/M3D_Shading.hlsli,
// M3D_ModelVS.hlsl and M3D_ModelPS.hlsl.
//
// PARITY CONTRACT: the in-app preview and the desktop wallpaper must produce the
// same colours. Any change here MUST be mirrored in the HLSL files (and vice versa).

export const MF = {
  BASE_TEX: 0x001,
  MR_TEX: 0x002,
  NORMAL_TEX: 0x004,
  OCCLUSION_TEX: 0x008,
  EMISSIVE_TEX: 0x010,
  TANGENTS: 0x020,
  VERTEX_COLOR: 0x040,
  DOUBLE_SIDED: 0x080,
  UNLIT: 0x100,
} as const;

export const ALPHA_OPAQUE = 0;
export const ALPHA_MASK = 1;
export const ALPHA_BLEND = 2;

export const VERTEX_SHADER = /* glsl */ `
precision highp float;
precision highp int;

uniform mat4 modelMatrix;
uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
uniform mat3 uNormalWorld;

in vec3 position;
in vec3 normal;
in vec4 tangent;
in vec2 uv;
in vec2 uv1;
in vec4 color;

out vec3 vWpos;
out vec3 vNrm;
out vec4 vTan;
out vec4 vUv;
out vec4 vCol;

void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * (viewMatrix * world);
  vWpos = world.xyz;
  vNrm = uNormalWorld * normal;
  vTan = vec4(mat3(modelMatrix) * tangent.xyz, tangent.w);
  vUv = vec4(uv, uv1);
  vCol = color;
}
`;

const SHADING = /* glsl */ `
const float PI = 3.14159265359;
const float RECIPROCAL_PI = 0.31830988618;

const vec3 ENV_SKY     = vec3(0.62, 0.64, 0.68);
const vec3 ENV_HORIZON = vec3(0.42, 0.41, 0.40);
const vec3 ENV_GROUND  = vec3(0.08, 0.075, 0.07);

const vec3 ENV_SH_A = vec3(1.172863, 1.178099, 1.204279);
const vec3 ENV_SH_B = vec3(0.678585, 0.710001, 0.766550);
const vec3 ENV_SH_C = vec3(-0.013090, -0.009818, -0.004675);

const vec3 ENV_LOBE_DIR[4] = vec3[4](
  vec3(-0.5998, 0.6762, 0.4271),
  vec3( 0.8517, 0.2662, 0.4515),
  vec3( 0.1520, 0.4560, -0.8770),
  vec3( 0.0000, 1.0000, 0.0000)
);
const float ENV_LOBE_SHARPNESS[4] = float[4](24.0, 14.0, 16.0, 8.0);
const vec3 ENV_LOBE_RADIANCE[4] = vec3[4](
  vec3(7.00, 6.79, 6.44),
  vec3(2.02, 2.11, 2.20),
  vec3(4.00, 4.00, 4.00),
  vec3(1.60, 1.60, 1.60)
);

vec3 envGradient(vec3 d) {
  float y = clamp(d.y, -1.0, 1.0);
  if (y >= 0.0) return mix(ENV_HORIZON, ENV_SKY, sqrt(y));
  return mix(ENV_HORIZON, ENV_GROUND, sqrt(-y));
}

vec3 envGradientIrradiance(vec3 n) {
  float y = n.y;
  return max(ENV_SH_A + ENV_SH_B * y + ENV_SH_C * (3.0 * y * y - 1.0), 0.0);
}

float sgIntegral(float sharpness) {
  return 2.0 * PI * (1.0 - exp(-2.0 * sharpness)) / sharpness;
}

float sgIrradiance(vec3 n, vec3 axis, float sharpness) {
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
  float y = (abs(x0) <= x1) ? nn * nn / x : clamp(muDotN, 0.0, 1.0);
  return (scale * y + bias) * sgIntegral(sharpness);
}

float sgConvolve(vec3 R, vec3 p, float lam, float lamR) {
  float d = dot(p, R);
  float lm = sqrt(max(lam * lam + lamR * lamR + 2.0 * lam * lamR * d, 1e-8));
  float expo = (lam * lam + 2.0 * lam * lamR * d) / (lm + lamR) - lam;
  float ratio = (1.0 - exp(-2.0 * lm)) / (1.0 - exp(-2.0 * lamR)) * (lamR / lm);
  return exp(expo) * ratio;
}

vec3 envIrradiance(vec3 n) {
  vec3 e = envGradientIrradiance(n);
  for (int i = 0; i < 4; ++i) {
    e += ENV_LOBE_RADIANCE[i] * sgIrradiance(n, ENV_LOBE_DIR[i], ENV_LOBE_SHARPNESS[i]);
  }
  return e;
}

vec3 envSpecular(vec3 R, float roughness) {
  float a = roughness * roughness;
  float lamR = min(0.5 / max(a * a, 1e-6), 8192.0);
  float w = roughness * roughness * (3.0 - 2.0 * roughness);
  vec3 s = mix(envGradient(R), envGradientIrradiance(R) * RECIPROCAL_PI, w);
  for (int i = 0; i < 4; ++i) {
    s += ENV_LOBE_RADIANCE[i] * sgConvolve(R, ENV_LOBE_DIR[i], ENV_LOBE_SHARPNESS[i], lamR);
  }
  return s;
}

float pow2(float x) { return x * x; }

vec3 F_Schlick(vec3 f0, float f90, float dotVH) {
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

vec3 BRDF_GGX(vec3 L, vec3 V, vec3 N, vec3 f0, float f90, float roughness) {
  float alpha = pow2(roughness);
  vec3 H = normalize(L + V);
  float dotNL = clamp(dot(N, L), 0.0, 1.0);
  float dotNV = clamp(dot(N, V), 0.0, 1.0);
  float dotNH = clamp(dot(N, H), 0.0, 1.0);
  float dotVH = clamp(dot(V, H), 0.0, 1.0);
  vec3 F = F_Schlick(f0, f90, dotVH);
  return F * (V_GGX_SmithCorrelated(alpha, dotNL, dotNV) * D_GGX(alpha, dotNH));
}

vec2 DFGApprox(float dotNV, float roughness) {
  const vec4 c0 = vec4(-1.0, -0.0275, -0.572, 0.022);
  const vec4 c1 = vec4(1.0, 0.0425, 1.04, -0.04);
  vec4 r = roughness * c0 + c1;
  float a004 = min(r.x * r.x, exp2(-9.28 * dotNV)) * r.x + r.y;
  return vec2(-1.04, 1.04) * a004 + r.zw;
}

vec3 NeutralToneMapping(vec3 color) {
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
  return mix(color, vec3(newPeak), g);
}

vec3 LinearToSRGB(vec3 v) {
  v = clamp(v, 0.0, 1.0);
  vec3 lo = v * 12.92;
  vec3 hi = pow(v, vec3(0.41666)) * 1.055 - 0.055;
  return vec3(v.r <= 0.0031308 ? lo.r : hi.r,
              v.g <= 0.0031308 ? lo.g : hi.g,
              v.b <= 0.0031308 ? lo.b : hi.b);
}
`;

export const FRAGMENT_SHADER = /* glsl */ `
precision highp float;
precision highp int;
${SHADING}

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

uniform vec3 uCameraPos;
uniform vec4 uKeyLightDir;      // xyz towards light, w intensity
uniform vec3 uKeyLightColor;
uniform vec2 uParams;           // x exposure, y environment
// three.js draws BackSide materials by flipping the front-face winding, which
// also flips gl_FrontFacing. -1 undoes that so faceSign means what
// SV_IsFrontFace means in the HLSL (no counterpart needed there).
uniform float uFaceFlip;

uniform vec4 uBaseColor;
uniform vec3 uEmissive;
uniform vec4 uSpecular;         // rgb colour, w factor
uniform vec4 uPbr;              // metallic, roughness, normal scale, occlusion strength
uniform vec4 uPbr2;             // alpha cutoff, clearcoat, clearcoat roughness, transmission
uniform float uIor;
uniform int uFlags;
uniform int uAlphaMode;
uniform int uTexCoordMask;
uniform vec3 uUv[10];           // two rows per slot

uniform sampler2D tBase;
uniform sampler2D tMR;
uniform sampler2D tNormal;
uniform sampler2D tOcclusion;
uniform sampler2D tEmissive;

in vec3 vWpos;
in vec3 vNrm;
in vec4 vTan;
in vec4 vUv;
in vec4 vCol;

out vec4 fragColor;

vec2 slotUv(int slot, vec4 uv) {
  vec2 t = ((uTexCoordMask >> slot) & 1) != 0 ? uv.zw : uv.xy;
  vec3 r0 = uUv[slot * 2];
  vec3 r1 = uUv[slot * 2 + 1];
  return vec2(dot(r0, vec3(t, 1.0)), dot(r1, vec3(t, 1.0)));
}

void main() {
  int flags = uFlags;
  int alphaMode = uAlphaMode;

  vec4 base = uBaseColor;
  if ((flags & MF_VERTEX_COLOR) != 0) base *= vCol;
  if ((flags & MF_BASE_TEX) != 0) base *= texture(tBase, slotUv(0, vUv));
  float alpha = base.a;
  if (alphaMode == ALPHA_MASK && alpha < uPbr2.x) discard;
  if (alphaMode != ALPHA_BLEND) alpha = 1.0;

  float exposure = uParams.x;
  if ((flags & MF_UNLIT) != 0) {
    vec3 c = LinearToSRGB(NeutralToneMapping(base.rgb * exposure));
    fragColor = vec4(c * alpha, alpha);
    return;
  }

  float faceSign = (gl_FrontFacing ? 1.0 : -1.0) * uFaceFlip;
  vec3 n0 = normalize(vNrm);
  vec3 geomN = n0 * faceSign;
  vec3 V = normalize(uCameraPos - vWpos);

  vec3 N = geomN;
  if ((flags & MF_NORMAL_TEX) != 0) {
    vec2 nuv = slotUv(2, vUv);
    vec3 m = texture(tNormal, nuv).xyz * 2.0 - 1.0;
    m.xy *= uPbr.z;
    vec3 T, B;
    if ((flags & MF_TANGENTS) != 0) {
      vec3 t0 = vTan.xyz - n0 * dot(n0, vTan.xyz);
      T = dot(t0, t0) > 1e-20 ? normalize(t0) : vec3(0.0);
      B = cross(n0, T) * (vTan.w < 0.0 ? -1.0 : 1.0);
    } else {
      vec3 dp1 = dFdx(vWpos);
      vec3 dp2 = dFdy(vWpos);
      vec2 duv1 = dFdx(nuv);
      vec2 duv2 = dFdy(nuv);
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
      T = lt > 1e-20 ? T * inversesqrt(lt) : vec3(0.0);
      B = lb > 1e-20 ? B * inversesqrt(lb) : vec3(0.0);
    }
    vec3 pn = T * m.x + B * m.y + n0 * m.z;
    N = dot(pn, pn) > 1e-12 ? normalize(pn) * faceSign : geomN;
  }

  float metallic = uPbr.x;
  float roughness = uPbr.y;
  if ((flags & MF_MR_TEX) != 0) {
    vec4 mr = texture(tMR, slotUv(1, vUv));
    roughness *= mr.g;
    metallic *= mr.b;
  }
  metallic = clamp(metallic, 0.0, 1.0);
  vec3 dxy = max(abs(dFdx(geomN)), abs(dFdy(geomN)));
  float geometryRoughness = max(max(dxy.x, dxy.y), dxy.z);
  roughness = min(max(roughness, 0.0525) + geometryRoughness, 1.0);

  float ior = uIor;
  float specularFactor = uSpecular.w;
  vec3 dielectricF0 = min(pow2((ior - 1.0) / (ior + 1.0)) * uSpecular.rgb, vec3(1.0)) * specularFactor;
  vec3 diffuseColor = base.rgb * (1.0 - metallic);
  vec3 f0 = mix(dielectricF0, base.rgb, metallic);
  float f90 = mix(specularFactor, 1.0, metallic);

  float ao = 1.0;
  if ((flags & MF_OCCLUSION_TEX) != 0) {
    ao = (texture(tOcclusion, slotUv(3, vUv)).r - 1.0) * uPbr.w + 1.0;
  }

  float envIntensity = uParams.y;
  float dotNV = clamp(dot(N, V), 0.0, 1.0);
  dotNV = max(dotNV, 1e-4);

  vec3 L = uKeyLightDir.xyz;
  vec3 lightColor = uKeyLightColor * uKeyLightDir.w;
  float dotNL = clamp(dot(N, L), 0.0, 1.0);
  vec3 irradiance = dotNL * lightColor;
  vec3 directSpecular = irradiance * BRDF_GGX(L, V, N, f0, f90, roughness);
  vec3 Fdirect = F_Schlick(f0, f90, clamp(dot(V, normalize(L + V)), 0.0, 1.0));
  vec3 directDiffuse = irradiance * diffuseColor * RECIPROCAL_PI * (1.0 - Fdirect);

  vec3 R = reflect(-V, N);
  R = normalize(mix(R, N, pow2(pow2(roughness))));
  vec3 radiance = envSpecular(R, roughness) * envIntensity;
  vec3 cosineIrradiance = envIrradiance(N) * envIntensity * RECIPROCAL_PI;

  vec2 fab = DFGApprox(dotNV, roughness);
  vec3 FssEss = f0 * fab.x + f90 * fab.y;
  float Ess = fab.x + fab.y;
  float Ems = 1.0 - Ess;
  vec3 Favg = f0 + (1.0 - f0) * 0.047619;
  vec3 Fms = FssEss * Favg / (1.0 - Ems * Favg);
  float specOcclusion = clamp(pow(abs(dotNV + ao), exp2(-16.0 * roughness - 1.0)) - 1.0 + ao, 0.0, 1.0);

  vec3 indirectSpecular = (radiance * FssEss + Fms * Ems * cosineIrradiance) * specOcclusion;
  vec3 indirectDiffuse = diffuseColor * (1.0 - (FssEss + Fms * Ems)) * cosineIrradiance * ao;

  vec3 diffusePart = directDiffuse + indirectDiffuse;
  vec3 specularPart = directSpecular + indirectSpecular;

  float clearcoat = uPbr2.y;
  if (clearcoat > 0.0) {
    float ccRough = min(max(uPbr2.z, 0.0525) + geometryRoughness, 1.0);
    float ccNV = max(clamp(dot(geomN, V), 0.0, 1.0), 1e-4);
    float ccNL = clamp(dot(geomN, L), 0.0, 1.0);
    vec3 ccDirect = ccNL * lightColor * BRDF_GGX(L, V, geomN, vec3(0.04), 1.0, ccRough);
    vec3 ccR = normalize(mix(reflect(-V, geomN), geomN, pow2(pow2(ccRough))));
    vec2 ccFab = DFGApprox(ccNV, ccRough);
    vec3 ccIndirect = envSpecular(ccR, ccRough) * envIntensity * (0.04 * ccFab.x + ccFab.y);
    vec3 Fcc = F_Schlick(vec3(0.04), 1.0, ccNV);
    float atten = 1.0 - clearcoat * Fcc.x;
    diffusePart *= atten;
    specularPart = specularPart * atten + (ccDirect + ccIndirect) * clearcoat;
  }

  vec3 emissive = uEmissive;
  if ((flags & MF_EMISSIVE_TEX) != 0) emissive *= texture(tEmissive, slotUv(4, vUv)).rgb;

  float transmission = uPbr2.w;
  vec3 color;
  float outAlpha = alpha;
  if (transmission > 0.0) {
    float a = alpha * (1.0 - transmission);
    vec3 lit = (diffusePart + emissive) * a + specularPart;
    float lum = dot(specularPart, vec3(0.2126, 0.7152, 0.0722));
    outAlpha = clamp(a + lum, 0.0, 1.0);
    color = lit / max(outAlpha, 1e-4);
  } else {
    color = diffusePart + specularPart + emissive;
  }

  vec3 encoded = LinearToSRGB(NeutralToneMapping(color * exposure));
  fragColor = vec4(encoded * outAlpha, outAlpha);
}
`;
