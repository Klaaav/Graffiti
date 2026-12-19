// M3D_ModelVS.hlsl — transforms the pre-baked (world-space) glTF geometry by the
// wallpaper placement matrix. Row-vector convention (mul(v, M)).

cbuffer CBFrame : register(b0) {
    float4x4 gWorld;
    float4x4 gViewProj;
    float4x4 gNormalMatrix;   // inverse-transpose of gWorld's 3x3 (rows 0..2)
    float4   gCameraPos;      // xyz
    float4   gKeyLightDir;    // xyz: unit vector towards the light, w: intensity
    float4   gKeyLightColor;  // rgb
    float4   gParams;         // x: exposure, y: environment intensity
};

struct VSIn {
    float3 pos : POSITION;
    float3 nrm : NORMAL;
    float4 tan : TANGENT;
    float2 uv0 : TEXCOORD0;
    float2 uv1 : TEXCOORD1;
    float4 col : COLOR0;
};

struct VSOut {
    float4 pos  : SV_POSITION;
    float3 wpos : TEXCOORD0;
    float3 nrm  : TEXCOORD1;
    float4 tan  : TEXCOORD2;
    float4 uv   : TEXCOORD3;
    float4 col  : COLOR0;
};

VSOut main(VSIn v) {
    VSOut o;
    float4 world = mul(float4(v.pos, 1.0), gWorld);
    o.pos  = mul(world, gViewProj);
    o.wpos = world.xyz;
    o.nrm  = mul(v.nrm, (float3x3)gNormalMatrix);
    o.tan  = float4(mul(v.tan.xyz, (float3x3)gWorld), v.tan.w);
    o.uv   = float4(v.uv0, v.uv1);
    o.col  = v.col;
    return o;
}
