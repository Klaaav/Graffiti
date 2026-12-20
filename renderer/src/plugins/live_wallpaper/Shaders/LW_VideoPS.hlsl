// Draws the current video frame (NV12 / P010) over the whole screen.
//   gScale    screen-to-video scale around the centre: <= 1 crops (fill),
//             > 1 letterboxes (fit; outside the video is black)
//   gRotation clockwise quarter turns needed to show the stored frame upright
//   gYuvR/G/B rows of rgb = M * (y, u, v) + offset (w), built on the CPU from
//             the file's colour matrix, range and bit depth
Texture2D<float>  tLuma   : register(t0);
Texture2D<float2> tChroma : register(t1);
SamplerState sLinear : register(s0);

cbuffer VideoCB : register(b0) {
    float2 gScale;
    float  gRotation;
    float  gPad;
    float4 gYuvR;
    float4 gYuvG;
    float4 gYuvB;
    float4 gCrop;    // visible part of the coded frame, in uv: x, y, w, h
};

float3 SampleRgb(float2 t) {
    t = gCrop.xy + t * gCrop.zw;
    float3 yuv = float3(tLuma.SampleLevel(sLinear, t, 0), tChroma.SampleLevel(sLinear, t, 0));
    return saturate(float3(dot(gYuvR.xyz, yuv) + gYuvR.w,
                           dot(gYuvG.xyz, yuv) + gYuvG.w,
                           dot(gYuvB.xyz, yuv) + gYuvB.w));
}

float4 main(float4 pos : SV_POSITION, float2 uv : TEXCOORD0) : SV_Target {
    float2 q = (uv - 0.5) * gScale + 0.5;   // position in the upright video, 0..1
    if (any(q < 0.0) || any(q > 1.0)) return float4(0.0, 0.0, 0.0, 1.0);

    // Upright q -> stored t for a frame that must turn clockwise to be upright.
    float2 t = q;
    if (gRotation > 2.5)      t = float2(1.0 - q.y, q.x);        // 270 degrees
    else if (gRotation > 1.5) t = 1.0 - q;                       // 180 degrees
    else if (gRotation > 0.5) t = float2(q.y, 1.0 - q.x);        // 90 degrees

    // 2x2 samples per screen pixel: clean downscaling of large videos (4K on
    // a 1080p screen) without mipmaps; no visible change when upscaling.
    float2 dx = ddx(t) * 0.25;
    float2 dy = ddy(t) * 0.25;
    float3 rgb = SampleRgb(t - dx - dy) + SampleRgb(t + dx - dy) +
                 SampleRgb(t - dx + dy) + SampleRgb(t + dx + dy);
    return float4(rgb * 0.25, 1.0);
}
