struct Globals {
    view_proj : mat4x4<f32>,
    camera_pos : vec4<f32>,
    light_dir : vec4<f32>,
};

struct Model {
    matrix : mat4x4<f32>,
};

struct Material {
    base_color_factor : vec4<f32>,
    mr_factor : vec4<f32>,
    surface : vec4<f32>, // alpha cutoff, blend, double sided, normal scale
    emissive : vec4<f32>,
};

@group(0) @binding(0) var<uniform> globals : Globals;
@group(1) @binding(0) var<uniform> model : Model;
@group(2) @binding(0) var<uniform> material : Material;
@group(2) @binding(1) var mat_sampler : sampler;
@group(2) @binding(2) var base_tex : texture_2d<f32>;
@group(2) @binding(3) var mr_tex : texture_2d<f32>;
@group(2) @binding(5) var emissive_tex : texture_2d<f32>;
@group(2) @binding(4) var normal_tex : texture_2d<f32>;

struct VsOut {
    @builtin(position) pos : vec4<f32>,
    @location(0) normal : vec3<f32>,
    @location(1) uv : vec2<f32>,
    @location(2) world_pos : vec3<f32>,
};

@vertex
fn vs_main(@location(0) position : vec3<f32>, @location(1) normal : vec3<f32>, @location(2) uv : vec2<f32>) -> VsOut {
    var out : VsOut;
    let world = model.matrix * vec4<f32>(position, 1.0);
    out.pos = globals.view_proj * world;
    out.world_pos = world.xyz;
    // Inverse transpose up to a positive scale, including nonuniform scale.
    let x = model.matrix[0].xyz;
    let y = model.matrix[1].xyz;
    let z = model.matrix[2].xyz;
    let cofactors = mat3x3<f32>(cross(y, z), cross(z, x), cross(x, y));
    out.normal = cofactors * normal * sign(dot(x, cross(y, z)));
    out.uv = uv;
    return out;
}

const PI : f32 = 3.14159265359;

fn distribution_ggx(n : vec3<f32>, h : vec3<f32>, rough : f32) -> f32 {
    let a = rough * rough;
    let a2 = a * a;
    let ndh = max(dot(n, h), 0.0);
    let ndh2 = ndh * ndh;
    let denom = (ndh2 * (a2 - 1.0) + 1.0);
    return a2 / max(PI * denom * denom, 0.0001);
}

fn geometry_schlick_ggx(nv : f32, rough : f32) -> f32 {
    let r = rough + 1.0;
    let k = (r * r) / 8.0;
    return nv / (nv * (1.0 - k) + k);
}

fn geometry_smith(n : vec3<f32>, v : vec3<f32>, l : vec3<f32>, rough : f32) -> f32 {
    let nv = max(dot(n, v), 0.0);
    let nl = max(dot(n, l), 0.0);
    return geometry_schlick_ggx(nv, rough) * geometry_schlick_ggx(nl, rough);
}

fn fresnel_schlick(cos_theta : f32, f0 : vec3<f32>) -> vec3<f32> {
    return f0 + (vec3<f32>(1.0) - f0) * pow(clamp(1.0 - cos_theta, 0.0, 1.0), 5.0);
}

// The swap chain may encode sRGB itself. Shade and tone map in linear light.
fn output_color(linear: vec3<f32>) -> vec3<f32> {
    if (globals.light_dir.w == 0.0) { return linear; }
    return select(1.055 * pow(linear, vec3<f32>(1.0 / 2.4)) - 0.055,
                  12.92 * linear, linear <= vec3<f32>(0.0031308));
}

@fragment
fn fs_main(in : VsOut, @builtin(front_facing) front : bool) -> @location(0) vec4<f32> {
    let base = material.base_color_factor * textureSample(base_tex, mat_sampler, in.uv);
    let base_color = base.rgb;
    let emission = material.emissive.rgb * textureSample(emissive_tex, mat_sampler, in.uv).rgb;
    let mr = textureSample(mr_tex, mat_sampler, in.uv);
    let metallic = clamp(material.mr_factor.x * mr.b, 0.0, 1.0);
    let roughness = clamp(material.mr_factor.y * mr.g, 0.04, 1.0);
    let n_tex = textureSample(normal_tex, mat_sampler, in.uv).xyz * 2.0 - vec3<f32>(1.0);
    // Derive a tangent frame from the actual UVs. No UVs or no normals
    // are legal in glTF. In those cases use the vertex or face normal.
    let dx = dpdx(in.world_pos);
    let dy = dpdy(in.world_pos);
    let du = dpdx(in.uv);
    let dv = dpdy(in.uv);
    if ((!front && material.surface.z == 0.0) || base.a < material.surface.x) { discard; }
    var N = normalize(cross(dy, dx));
    if (dot(in.normal, in.normal) > 0.0) {
        N = normalize(in.normal) * select(-1.0, 1.0, front);
    }
    let orientation = sign(du.x * dv.y - du.y * dv.x);
    let t = (dx * dv.y - dy * du.y) * orientation;
    let b = (dy * du.x - dx * dv.x) * orientation;
    let tangent = t - N * dot(N, t);
    let bitangent = b - N * dot(N, b);
    let len2 = max(dot(tangent, tangent), dot(bitangent, bitangent));
    if (len2 > 0.0 && material.surface.w != 0.0) {
        let bump = (tangent * n_tex.x + bitangent * n_tex.y) * inverseSqrt(len2);
        N = normalize(N * n_tex.z + bump * material.surface.w);
    }

    let V = normalize(globals.camera_pos.xyz - in.world_pos);
    let L = normalize(globals.light_dir.xyz);
    let H = normalize(V + L);

    let nl = max(dot(N, L), 0.0);
    let f0 = mix(vec3<f32>(0.04), base_color, metallic);

    let ndf = distribution_ggx(N, H, roughness);
    let g = geometry_smith(N, V, L, roughness);
    let f = fresnel_schlick(max(dot(H, V), 0.0), f0);

    let numerator = ndf * g * f;
    let denominator = 4.0 * max(dot(N, V), 0.0) * nl + 0.0001;
    let specular = numerator / denominator;

    let kd = (vec3<f32>(1.0) - f) * (1.0 - metallic);
    let diffuse = kd * base_color / PI;

    // Broad sky, strip light and rim give metals a studio reflection
    // without requiring an environment file alongside the attachment.
    let r = reflect(-V, N);
    let sky = mix(vec3<f32>(0.12, 0.11, 0.10), vec3<f32>(0.53, 0.62, 0.76), N.y * 0.5 + 0.5);
    let strip = pow(max(dot(r, normalize(vec3<f32>(0.8, 0.55, -0.4))), 0.0),
                    mix(36.0, 2.0, roughness));
    let studio = sky + vec3<f32>(1.8, 2.1, 2.5) * strip * (1.0 - roughness);
    let fresnel = fresnel_schlick(max(dot(N, V), 0.0), f0);
    let color = emission + sky * kd * base_color + studio * fresnel + 2.6 * (diffuse + specular) * nl;
    let mapped = clamp((color * (2.51 * color + 0.03)) / (color * (2.43 * color + 0.59) + 0.14),
                       vec3<f32>(0.0), vec3<f32>(1.0));
    return vec4<f32>(output_color(mapped), select(1.0, base.a, material.surface.y != 0.0));
}

struct GridVsOut {
    @builtin(position) pos : vec4<f32>,
};

@vertex
fn vs_grid(@location(0) position : vec3<f32>) -> GridVsOut {
    var out : GridVsOut;
    out.pos = globals.view_proj * model.matrix * vec4<f32>(position, 1.0);
    return out;
}

@fragment
fn fs_grid() -> @location(0) vec4<f32> {
    return vec4<f32>(output_color(vec3<f32>(0.068, 0.083, 0.106)), 1.0);
}
