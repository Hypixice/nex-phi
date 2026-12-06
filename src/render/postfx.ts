import { evalUniformTrack } from '../core/anim.ts';
import type { ExtraEffect } from '../core/types.ts';
import type { GL2Batcher, GLFramebuffer } from './gl.ts';

const FULLSCREEN_VERT = `#version 300 es
precision highp float;
out vec2 uv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  uv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

/**
 * Phira-aligned built-in shaders with exact `// %default%` uniform annotations
 * so effects without explicit `vars` render identically to Phira.
 */
const BUILTIN_SHADERS: Record<string, string> = {
  chromatic: `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screenTexture;
uniform float sampleCount; // %3.0%
uniform float power; // %0.01%
out vec4 fragColor;
void main() {
  int n = clamp(int(sampleCount), 1, 16);
  vec2 dir = (uv - 0.5) * power;
  vec3 acc = vec3(0.0);
  for (int i = 0; i < 16; i++) {
    if (i >= n) break;
    float f = (float(i) / max(1.0, float(n - 1))) - 0.5;
    acc.r += texture(screenTexture, clamp(uv + dir * (1.0 + f), 0.0, 1.0)).r;
    acc.g += texture(screenTexture, clamp(uv + dir * f, 0.0, 1.0)).g;
    acc.b += texture(screenTexture, clamp(uv - dir * (1.0 - f), 0.0, 1.0)).b;
  }
  acc /= float(n);
  fragColor = vec4(acc, texture(screenTexture, uv).a);
}`,

  grayscale: `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screenTexture;
uniform float factor; // %1.0%
out vec4 fragColor;
void main() {
  vec4 c = texture(screenTexture, uv);
  float gray = dot(c.rgb, vec3(0.299, 0.587, 0.114));
  fragColor = vec4(mix(c.rgb, vec3(gray), clamp(factor, 0.0, 1.0)), c.a);
}`,

  vignette: `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screenTexture;
uniform vec2 screenSize;
uniform vec4 color; // %0.0, 0.0, 0.0, 1.0%
uniform float extend; // %0.25%
uniform float radius; // %15.0%
out vec4 fragColor;
void main() {
  vec4 c = texture(screenTexture, uv);
  vec2 d = uv * (1.0 - uv.yx);
  float vig = clamp(pow(max(0.0, d.x * d.y * radius), max(0.001, extend)), 0.0, 1.0);
  fragColor = vec4(mix(color.rgb, c.rgb, mix(1.0, vig, color.a)), c.a);
}`,

  pixel: `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screenTexture;
uniform vec2 screenSize;
uniform float size; // %10.0%
out vec4 fragColor;
void main() {
  float s = max(1.0, size);
  vec2 cell = vec2(s) / max(screenSize, vec2(1.0));
  vec2 snapped = floor(uv / cell) * cell + cell * 0.5;
  fragColor = texture(screenTexture, snapped);
}`,

  glitch: `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screenTexture;
uniform float time;
uniform float power; // %0.03%
uniform float rate; // %0.6%
uniform float speed; // %5.0%
uniform float blockCount; // %30.5%
uniform float colorRate; // %0.01%
out vec4 fragColor;
float rand(float s) {
  return fract(sin(dot(vec2(s, s), vec2(12.9898, 78.233))) * 43758.5453);
}
void main() {
  float enableShift = float(rand(floor(time * speed)) < rate);
  vec2 fixedUv = uv;
  fixedUv.x += (rand(floor(uv.y * blockCount) / blockCount + time) - 0.5) * power * enableShift;
  fixedUv.x = clamp(fixedUv.x, 0.0, 1.0);
  vec4 pixelColor = texture(screenTexture, fixedUv);
  pixelColor.r = mix(pixelColor.r, texture(screenTexture, vec2(clamp(fixedUv.x + colorRate, 0.0, 1.0), fixedUv.y)).r, enableShift);
  pixelColor.b = mix(pixelColor.b, texture(screenTexture, vec2(clamp(fixedUv.x - colorRate, 0.0, 1.0), fixedUv.y)).b, enableShift);
  fragColor = pixelColor;
}`,

  circleBlur: `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screenTexture;
uniform vec2 screenSize;
uniform float size; // %10.0%
out vec4 fragColor;
void main() {
  vec2 radius = vec2(max(0.0, size)) / max(screenSize, vec2(1.0));
  vec4 acc = texture(screenTexture, uv);
  float count = 1.0;
  for (int i = 0; i < 12; i++) {
    float ang = float(i) * 0.52359878;
    vec2 off = vec2(cos(ang), sin(ang)) * radius;
    acc += texture(screenTexture, clamp(uv + off, 0.0, 1.0));
    acc += texture(screenTexture, clamp(uv + off * 0.5, 0.0, 1.0));
    count += 2.0;
  }
  fragColor = acc / count;
}`,

  radialBlur: `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screenTexture;
uniform float centerX; // %0.5%
uniform float centerY; // %0.5%
uniform float power; // %0.01%
uniform float sampleCount; // %6.0%
out vec4 fragColor;
void main() {
  int n = clamp(int(sampleCount), 1, 32);
  vec2 center = vec2(centerX, centerY);
  vec2 dir = (uv - center) * power;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 32; i++) {
    if (i >= n) break;
    acc += texture(screenTexture, clamp(uv - dir * float(i), 0.0, 1.0));
  }
  fragColor = acc / float(n);
}`,

  fisheye: `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screenTexture;
uniform vec2 screenSize;
uniform float power; // %-0.1%
out vec4 fragColor;
void main() {
  vec2 p = uv - 0.5;
  float prop = screenSize.x / max(screenSize.y, 1.0);
  vec2 m = vec2(0.5, 0.5 / prop);
  vec2 d = vec2(uv.x, uv.y / prop) - m;
  float r = length(d);
  float bind = (power > 0.0) ? length(m) : ((prop < 1.0) ? m.x : m.y);
  vec2 u = uv;
  if (power > 0.0001) {
    u = m + normalize(d + vec2(1e-5)) * tan(r * power) * bind / tan(bind * power);
    u.y *= prop;
  } else if (power < -0.0001) {
    u = m + normalize(d + vec2(1e-5)) * atan(r * -power * 10.0) * bind / atan(-power * bind * 10.0);
    u.y *= prop;
  }
  if (u.x < 0.0 || u.x > 1.0 || u.y < 0.0 || u.y > 1.0) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
  } else {
    fragColor = texture(screenTexture, u);
  }
}`,

  shockwave: `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screenTexture;
uniform vec2 screenSize;
uniform float progress; // %0.2%
uniform float centerX; // %0.5%
uniform float centerY; // %0.5%
uniform float width; // %0.1%
uniform float distortion; // %0.8%
uniform float expand; // %10.0%
out vec4 fragColor;
void main() {
  vec2 center = vec2(centerX, centerY);
  float aspect = screenSize.x / max(screenSize.y, 1.0);
  vec2 dir = (uv - center) * vec2(aspect, 1.0);
  float d = length(dir);
  float ring = abs(d - progress);
  float mask = smoothstep(max(0.001, width), 0.0, ring);
  vec2 offset = normalize(dir + vec2(1e-5)) * mask * distortion * 0.05 * (1.0 - progress);
  offset.x /= aspect;
  fragColor = texture(screenTexture, clamp(uv - offset, 0.0, 1.0));
}`,

  noise: `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screenTexture;
uniform float time;
uniform float seed; // %81.0%
uniform float power; // %0.03%
out vec4 fragColor;
float rand(vec2 co) {
  return fract(sin(dot(co, vec2(12.9898, 78.233))) * 43758.5453);
}
void main() {
  vec4 c = texture(screenTexture, uv);
  float n = (rand(uv * 512.0 + vec2(time, seed)) - 0.5) * power * 2.0;
  fragColor = vec4(clamp(c.rgb + vec3(n), 0.0, 1.0), c.a);
}`,

  blit: `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D screenTexture;
out vec4 fragColor;
void main() {
  fragColor = texture(screenTexture, uv);
}`,
};

interface DefaultUniform {
  name: string;
  value: number | number[];
}

interface CompiledShader {
  program: WebGLProgram;
  defaults: DefaultUniform[];
}

/**
 * Parse Phira's `uniform <type> <name>; // %<defaultValue>%` declarations.
 */
function parseShaderDefaults(src: string): DefaultUniform[] {
  const out: DefaultUniform[] = [];
  const re = /uniform\s+(float|vec2|vec3|vec4)\s+(\w+)\s*;\s*\/\/\s*%([^%]+)%/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const typeName = m[1];
    const name = m[2];
    const rawVal = m[3].trim();
    if (typeName === 'float') {
      const n = parseFloat(rawVal);
      if (Number.isFinite(n)) out.push({ name, value: n });
    } else {
      const nums = rawVal.split(',').map((s) => parseFloat(s.trim()));
      if (nums.every((n) => Number.isFinite(n))) {
        out.push({ name, value: nums });
      }
    }
  }
  return out;
}

/**
 * Translate a Phira GLSL ES 1.00 / `#version 100` fragment shader into valid WebGL2 `#version 300 es`.
 */
function upgradeCustomShader(raw: string): string {
  if (raw.includes('#version 300 es')) return raw;
  let body = raw
    .replace(/^\uFEFF/, '')
    .replace(/#version\s+\d+(\s+es)?/g, '')
    .replace(/\bprecision\s+(lowp|mediump|highp)\s+float\s*;/g, '')
    .replace(/\bvarying\s+/g, 'in ')
    .replace(/\btexture2D\s*\(/g, 'texture(')
    .replace(/\bgl_FragColor\b/g, 'fragColor');

  if (!/\bout\s+vec4\s+fragColor\b/.test(body)) {
    body = `out vec4 fragColor;\n` + body;
  }
  return `#version 300 es\nprecision highp float;\n` + body;
}

export class PostFxManager {
  private readonly batcher: GL2Batcher;
  private readonly compiled = new Map<string, CompiledShader | null>();
  private readonly emptyVao: WebGLVertexArrayObject;

  constructor(batcher: GL2Batcher) {
    this.batcher = batcher;
    this.emptyVao = batcher.gl.createVertexArray()!;
  }

  public registerCustomShaders(shaders: Map<string, string>): void {
    for (const [name, src] of shaders.entries()) {
      const clean = name.replace(/^\//, '');
      const keySlash = `/${clean}`;
      if (this.compiled.has(keySlash)) continue;
      try {
        const defaults = parseShaderDefaults(src);
        const upgraded = upgradeCustomShader(src);
        const program = this.batcher.createProgram(FULLSCREEN_VERT, upgraded);
        const entry: CompiledShader = { program, defaults };
        this.compiled.set(keySlash, entry);
        this.compiled.set(clean, entry);
        this.compiled.set(name, entry);
      } catch (err) {
        console.warn(`[phiplay-core] Failed to compile custom shader "${name}":`, err);
        this.compiled.set(keySlash, null);
        this.compiled.set(clean, null);
      }
    }
  }

  private getShader(shaderName: string): CompiledShader | null {
    if (this.compiled.has(shaderName)) {
      return this.compiled.get(shaderName) ?? null;
    }
    const clean = shaderName.replace(/^\//, '');
    if (this.compiled.has(clean)) {
      return this.compiled.get(clean) ?? null;
    }
    const builtin = BUILTIN_SHADERS[clean];
    if (!builtin) return null;
    try {
      const defaults = parseShaderDefaults(builtin);
      const program = this.batcher.createProgram(FULLSCREEN_VERT, builtin);
      const entry: CompiledShader = { program, defaults };
      this.compiled.set(shaderName, entry);
      this.compiled.set(clean, entry);
      return entry;
    } catch (err) {
      console.warn(`[phiplay-core] Failed to compile builtin shader "${clean}":`, err);
      this.compiled.set(shaderName, null);
      return null;
    }
  }

  private setUniformValue(prog: WebGLProgram, name: string, val: number | number[]): void {
    const gl = this.batcher.gl;
    const loc = gl.getUniformLocation(prog, name);
    if (!loc) return;
    if (typeof val === 'number') {
      gl.uniform1f(loc, val);
    } else if (val.length === 2) {
      gl.uniform2f(loc, val[0], val[1]);
    } else if (val.length === 3) {
      gl.uniform3f(loc, val[0], val[1], val[2]);
    } else if (val.length >= 4) {
      // Phira extra.json stores vec4 color uniforms in [0..255] RGBA; normalize to [0..1]
      const is255 = val[0] > 1 || val[1] > 1 || val[2] > 1 || val[3] > 1;
      const s = is255 ? 1 / 255 : 1;
      gl.uniform4f(loc, val[0] * s, val[1] * s, val[2] * s, val[3] * s);
    }
  }

  /**
   * Run active `extra.json` effects using ping-pong FBOs, finally blitting to the default framebuffer.
   */
  public applyEffects(
    effects: ExtraEffect[],
    time: number,
    srcFbo: GLFramebuffer,
    dstFbo: GLFramebuffer,
  ): void {
    const gl = this.batcher.gl;
    const active: Array<{ ef: ExtraEffect; sh: CompiledShader }> = [];
    for (let i = 0; i < effects.length; i++) {
      const ef = effects[i];
      if (time < ef.startTime || time > ef.endTime) continue;
      const sh = this.getShader(ef.shader);
      if (sh) active.push({ ef, sh });
    }

    let readFbo = srcFbo;
    let writeFbo = dstFbo;

    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.emptyVao);

    if (active.length === 0) {
      const blit = this.getShader('blit');
      if (blit) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
        gl.useProgram(blit.program);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, readFbo.tex);
        gl.uniform1i(gl.getUniformLocation(blit.program, 'screenTexture'), 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    } else {
      for (let i = 0; i < active.length; i++) {
        const { ef, sh } = active[i];
        const prog = sh.program;
        const isLast = i === active.length - 1;
        if (isLast) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
        } else {
          gl.bindFramebuffer(gl.FRAMEBUFFER, writeFbo.fbo);
          gl.viewport(0, 0, writeFbo.width, writeFbo.height);
        }

        gl.useProgram(prog);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, readFbo.tex);

        const texLoc = gl.getUniformLocation(prog, 'screenTexture');
        if (texLoc) gl.uniform1i(texLoc, 0);
        const timeLoc = gl.getUniformLocation(prog, 'time');
        if (timeLoc) gl.uniform1f(timeLoc, time);
        const sizeLoc = gl.getUniformLocation(prog, 'screenSize');
        if (sizeLoc) gl.uniform2f(sizeLoc, readFbo.width, readFbo.height);
        const uvScaleLoc = gl.getUniformLocation(prog, 'UVScale');
        if (uvScaleLoc) gl.uniform2f(uvScaleLoc, 1.0, 1.0);

        // 1. Apply Phira %default% uniform values first
        for (let d = 0; d < sh.defaults.length; d++) {
          this.setUniformValue(prog, sh.defaults[d].name, sh.defaults[d].value);
        }

        // 2. Apply animated / explicit `extra.json` `vars` overrides
        for (let u = 0; u < ef.uniforms.length; u++) {
          const uni = ef.uniforms[u];
          const val = evalUniformTrack(uni.track, time);
          this.setUniformValue(prog, uni.name, val);
        }

        gl.drawArrays(gl.TRIANGLES, 0, 3);

        const tmp = readFbo;
        readFbo = writeFbo;
        writeFbo = tmp;
      }
    }

    gl.bindVertexArray(null);
    gl.enable(gl.BLEND);
  }

  public clearCustomShaders(): void {
    const gl = this.batcher.gl;
    const seen = new Set<WebGLProgram>();
    for (const [k, entry] of this.compiled.entries()) {
      const clean = k.replace(/^\//, '');
      if (!(clean in BUILTIN_SHADERS)) {
        if (entry && !seen.has(entry.program)) {
          seen.add(entry.program);
          gl.deleteProgram(entry.program);
        }
        this.compiled.delete(k);
      }
    }
  }

  public destroy(): void {
    const gl = this.batcher.gl;
    const seen = new Set<WebGLProgram>();
    for (const entry of this.compiled.values()) {
      if (entry && !seen.has(entry.program)) {
        seen.add(entry.program);
        gl.deleteProgram(entry.program);
      }
    }
    this.compiled.clear();
    gl.deleteVertexArray(this.emptyVao);
  }
}
