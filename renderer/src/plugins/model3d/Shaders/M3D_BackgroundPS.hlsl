// Background image, "cover" fit. Texels are written unmodified (no colour
// management), matching how the in-app preview shows it as a CSS background.
cbuffer CBBackground : register(b0) {
    float4 gUvScaleOffset;   // xy: scale, zw: offset
};

Texture2D tImage : register(t0);
SamplerState sLinear : register(s0);

float4 main(float4 pos : SV_POSITION, float2 uv : TEXCOORD0) : SV_TARGET {
    float2 t = uv * gUvScaleOffset.xy + gUvScaleOffset.zw;
    return float4(tImage.Sample(sLinear, t).rgb, 1.0);
}
