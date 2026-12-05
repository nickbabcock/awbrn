// The sharp view's filter (see `SharpViewFilter` in sharp_view.rs). Pixi's
// presenter (web/src/engine/render/pixi/presenter.ts) filters alike.

struct Filter {
    offset: vec2<f32>,
    ratio: f32,
}

@group(2) @binding(0) var<uniform> filter_params: Filter;
@group(2) @binding(1) var scene: texture_2d<f32>;

// A texel in linear light, the nearest one inside the image.
fn texel(at: vec2<i32>, size: vec2<i32>) -> vec4<f32> {
    return textureLoad(scene, clamp(at, vec2<i32>(0), size - 1), 0);
}

@fragment
fn fragment(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let size = vec2<i32>(textureDimensions(scene));
    // This device pixel's middle, in the image's pixels, y down, and the
    // texels whose middles are either side of it.
    let at = (position.xy - filter_params.offset) * filter_params.ratio - 0.5;
    let low = floor(at);
    // How much of a device pixel `ratio` texels wide the far texel covers.
    let t = clamp((at - low - 0.5) / filter_params.ratio + 0.5, vec2<f32>(0.0), vec2<f32>(1.0));
    let i = vec2<i32>(low);
    let top = mix(texel(i, size), texel(i + vec2<i32>(1, 0), size), t.x);
    let bottom = mix(texel(i + vec2<i32>(0, 1), size), texel(i + vec2<i32>(1, 1), size), t.x);
    return mix(top, bottom, t.y);
}
