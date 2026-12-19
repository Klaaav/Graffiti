// Composites the (premultiplied) model layer over the background. The viewport
// covers only the model's region; the layer may be rendered below display
// resolution and bilinear filtering upsamples it.
cbuffer CBLayer : register(b0) {
    float4 gUvScaleOffset;   // xy: used part of the layer texture, zw: offset
};

Texture2D tModel : register(t0);
SamplerState sLinear : register(s0);

float4 main(float4 pos : SV_POSITION, float2 uv : TEXCOORD0) : SV_TARGET {
    return tModel.Sample(sLinear, uv * gUvScaleOffset.xy + gUvScaleOffset.zw);
}
