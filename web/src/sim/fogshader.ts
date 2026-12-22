// True exponential (Beer–Lambert) fog for three.js.
// Replaces three's fog chunks so every fogged fragment gets
//   colour = J * t + A * (1 - t),   t = exp(-∫ beta ds)  along the eye ray,
// where ds is EYE distance (not view depth) and beta comes from the drifting fog-bank field.
// Because the field only varies along the road (z), the integral along a straight ray is
//   ∫ beta ds = dist * (C(zf) - C(0)) / zf     with C the cumulative table from FogBanks.
// In a linear render target this is exactly the image-formation model the on-board estimator
// inverts, so "sim truth" vs "estimate" is a fair physical test.
import * as THREE from 'three';

export const FOG_N = 256;
export const FOG_Z0 = -100;   // table starts 100 m behind the camera
export const FOG_STEP = 10;   // metres per sample → covers to +2450 m

export const fogUniforms = {
  uFogCum: { value: new Float32Array(FOG_N) as unknown as number[] },
  uFogBetaHere: { value: 0.002 },
};

let patched = false;
export function patchFogChunks() {
  if (patched) return; patched = true;
  THREE.ShaderChunk.fog_pars_vertex = /* glsl */`
#ifdef USE_FOG
  varying vec3 vFogPos;
#endif`;
  THREE.ShaderChunk.fog_vertex = /* glsl */`
#ifdef USE_FOG
  vFogPos = mvPosition.xyz;
#endif`;
  THREE.ShaderChunk.fog_pars_fragment = /* glsl */`
#ifdef USE_FOG
  uniform vec3 fogColor;
  varying vec3 vFogPos;
  uniform vec4 uFogCum[${FOG_N / 4}];
  float dhS(int i) { return uFogCum[i >> 2][i & 3]; }
  uniform float uFogBetaHere;
  float dhCum(float z) {
    float fi = (z - (${FOG_Z0.toFixed(1)})) / ${FOG_STEP.toFixed(1)};
    if (fi <= 0.0) return dhS(0) + (z - (${FOG_Z0.toFixed(1)})) * uFogBetaHere;
    if (fi >= ${(FOG_N - 1).toFixed(1)}) {
      float slope = (dhS(${FOG_N - 1}) - dhS(${FOG_N - 2})) / ${FOG_STEP.toFixed(1)};
      return dhS(${FOG_N - 1}) + (z - (${(FOG_Z0 + (FOG_N - 1) * FOG_STEP).toFixed(1)})) * slope;
    }
    int i = int(floor(fi));
    float f = fi - float(i);
    return mix(dhS(i), dhS(i + 1), f);
  }
  float dhOpticalDepth(vec3 p) {
    float dist = length(p);
    float zf = -p.z;
    if (abs(zf) < 1.0) return uFogBetaHere * dist;
    return dist * (dhCum(zf) - dhCum(0.0)) / zf;
  }
#endif`;
  THREE.ShaderChunk.fog_fragment = /* glsl */`
#ifdef USE_FOG
  float dhT = exp(-dhOpticalDepth(vFogPos));
  #ifdef FOG_ADDITIVE
    gl_FragColor.rgb *= dhT; // emitters only get attenuated, no extra airlight
  #else
    vec3 dhA = fogColor; // three already hands fogColor over in the output colour space
    gl_FragColor.rgb = gl_FragColor.rgb * dhT + dhA * (1.0 - dhT);
  #endif
#endif`;
}

const hooked = new WeakSet<THREE.Material>();
/** Inject the shared fog uniforms (by reference) into a material's program. */
export function fogify(m: THREE.Material) {
  if (hooked.has(m)) return;
  hooked.add(m);
  const prev = m.onBeforeCompile?.bind(m);
  m.onBeforeCompile = (shader, renderer) => {
    shader.uniforms.uFogCum = fogUniforms.uFogCum;
    shader.uniforms.uFogBetaHere = fogUniforms.uFogBetaHere;
    prev?.(shader, renderer);
  };
}

export function fogifyTree(root: THREE.Object3D) {
  root.traverse((o) => {
    const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
    if (!mat) return;
    (Array.isArray(mat) ? mat : [mat]).forEach(fogify);
  });
}
