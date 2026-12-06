import { evalNumberTrack } from '../core/anim.ts';
import { evalEasing, evalEasingId } from '../core/easing.ts';
import type { EasingSpec, NoiseArea, NoisePoint } from '../core/types.ts';
import type { GL2Batcher, GLTexture } from './gl.ts';
import { FRAG_SRC, VERT_BLOCK } from './noiseShader.ts';
import { NOISE_DISPLACE_SRC, NOISE_SPARK_SRC, NOISE_TEXTURE_SRC } from './noiseTextures.ts';

const BASE_FLOATS: Record<string, number> = {
  _EdgeOpacity: 0.8,
  _FillStrength: 0.667,
  _FillOpacity: 0.667,
  _GlowIntensity: 0.8,
  _SparkMapOpacity: 5.69,
  _SparkHueShiftAmount: 0.2,
  _SparkDisplaceIntensity: 2.39,
  _DisplaceBlendIntensity: 0.411,
  _DisplaceSpeed: 1.5,
  _DisplaceStrength: 0.15,
  _TouchPosShine: 1,
  _TouchPosRadius: 0.5,
  _TouchPosSDFSmoothness: 0.47,
  _TouchPosSDFFalloff: 0.41,
  _BackgroundPixelScale: 6,
  uDisabledFillOpacity: 0.4,
  uDisabledSparkOpacity: 3.5,
  uDisabledSparkIntensity: 2.29,
  uDisabledSpeed: 0.3,
  _ShineSpeed: 37.9,
  _ShineBrightness: 0.12,
  _TouchDisplaceSpeed: 2.9,
  _TouchDisplaceStrength: 0.08,
  _NoiseEvoSpeed: 0.03,
  _NoiseDirChangeSpeed: 60,
  _NoiseDisplaceStrength: 0.08,
  _NoiseRadius: 0.48,
  _NoiseSmoothness: 1,
  _SDFCellSize: 0.11,
  _SDFSmoothness: 0.63,
  _SDFFalloff: 0.34,
  _SDFMoveSpeed: 9.3,
  _TouchBackgroundPixelScale: 8,
};

const BASE_COLORS: Record<string, number[]> = {
  _EdgeColor: [1, 0.33018857, 0.33018857, 1],
  _FillColor: [0.7132075, 0.23549296, 0.23549296, 1],
  _GlowColor: [1, 0.17924517, 0.17924517, 1],
  _DisplaceDirection: [1, 1, 0, 0],
  uDisabledFillColor: [0.497, 0.13766898, 0.13766898, 1],
  _ShineColor: [1, 1, 1, 1],
  _TouchDisplaceDirection: [1, 1, 0, 0],
  _NoiseTint: [1, 0, 0, 1],
  _TouchGlowColor: [1, 0, 0, 1],
};

const SPARK_TINT = [1, 0.28490567, 0.28490567];
const DISABLED_SPARK_TINT = [0.31132078, 0.077830195, 0.077830195];

const SHADER_PREFIX = `#version 100
precision highp float;
`;

export interface NoiseTouchPoint {
  /** Normalized x * (W / H) */
  x: number;
  /** Normalized 0..1 from bottom */
  y: number;
  scale?: number;
}

export interface NoisePose {
  center: NoisePoint;
  size: NoisePoint;
  angle: number;
}

/** Exact PGS NoiseArea easing table (0..14) with 100-step linear interpolation. */
function noiseEasePgsRaw(n: number, t: number): number {
  const x = Math.min(1, Math.max(0, t));
  switch (n) {
    case 1: return 1 - Math.cos((x * Math.PI) / 2);
    case 2: return Math.sin((x * Math.PI) / 2);
    case 3: return (1 - Math.cos(Math.PI * x)) / 2;
    case 4: return x * x;
    case 5: return 1 - (1 - x) * (1 - x);
    case 6: return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
    case 7: return x * x * x;
    case 8: return 1 - Math.pow(1 - x, 3);
    case 9: return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
    case 10: return x * x * x * x;
    case 11: return 1 - Math.pow(1 - x, 4);
    case 12: return x < 0.5 ? 8 * x * x * x * x : 1 - Math.pow(-2 * x + 2, 4) / 2;
    case 13: return 0;
    case 14: return 1;
    default: return x;
  }
}

function noiseEase(isRpe: boolean, type: number, t01: number, spec?: EasingSpec): number {
  if (spec) return evalEasing(spec, t01);
  if (isRpe) return evalEasingId(type, t01);
  const t = Math.min(1, Math.max(0, t01)) * 100;
  const i = Math.min(100, Math.max(0, Math.floor(t)));
  const a = noiseEasePgsRaw(type, i / 100);
  return a + (noiseEasePgsRaw(type, Math.min(100, i + 1) / 100) - a) * (t - i);
}

const noiseRatio = (t: number, a: number, b: number) =>
  b <= a ? 1 : Math.min(1, Math.max(0, (t - a) / (b - a)));
const noiseWorld = (pt: NoisePoint, aspect: number): NoisePoint => ({
  x: (pt.x - 0.5) * 10 * aspect,
  y: (pt.y - 0.5) * 10,
});
const noiseRotate = (pt: NoisePoint, angle: number): NoisePoint => {
  const c = Math.cos(angle);
  const sn = Math.sin(angle);
  return { x: c * pt.x - sn * pt.y, y: sn * pt.x + c * pt.y };
};
const noiseSafeDiv = (a: number, b: number) => (Math.abs(b) < 1e-30 ? 1 : a / b);

export type NoisePhase = 'hidden' | 'disabled' | 'ready' | 'active';

export function noisePhaseAt(area: NoiseArea, t: number): NoisePhase {
  if (t < area.appearTime || t >= area.disappearTime) return 'hidden';
  for (let i = 0; i < area.intervals.length; i++) {
    const iv = area.intervals[i];
    if (t >= iv.start && t < iv.end) return 'active';
  }
  for (let i = 0; i < area.intervals.length; i++) {
    const iv = area.intervals[i];
    if (iv.readyFlash > 0 && t >= iv.start - iv.readyFlash && t < iv.start) return 'ready';
  }
  return 'disabled';
}

export function evalNoisePose(area: NoiseArea, t: number, aspect: number): NoisePose {
  const lo = noiseWorld(area.bottomLeft, aspect);
  const hi = noiseWorld(area.topRight, aspect);

  // Fast, exact O(log N) path for RPE-Next BlockAreas (supports customEasing.curve.nodes natively!)
  if (area.isRpe && (area.rpeMoveX || area.rpeScaleX || area.rpeRotate)) {
    const cxRpe = area.rpeMoveX ? evalNumberTrack(area.rpeMoveX, t) : ((area.bottomLeft.x + area.topRight.x) * 0.5 - 0.5) * 1350;
    const cyRpe = area.rpeMoveY ? evalNumberTrack(area.rpeMoveY, t) : ((area.bottomLeft.y + area.topRight.y) * 0.5 - 0.5) * 900;
    const sx = area.rpeScaleX ? evalNumberTrack(area.rpeScaleX, t) : 1;
    const sy = area.rpeScaleY ? evalNumberTrack(area.rpeScaleY, t) : 1;
    const angle = area.rpeRotate ? evalNumberTrack(area.rpeRotate, t) : 0;
    return {
      center: {
        x: (cxRpe / 1350) * 10 * aspect,
        y: (cyRpe / 900) * 10,
      },
      size: {
        x: Math.abs((hi.x - lo.x) * sx),
        y: Math.abs((hi.y - lo.y) * sy),
      },
      angle,
    };
  }

  const base = { x: (lo.x + hi.x) * 0.5, y: (lo.y + hi.y) * 0.5 };
  let center = base;
  let scale = { x: 1, y: 1 };

  const sc = area.scaleEvents;
  if (sc.length > 0) {
    scale = { x: sc[0].scale.x, y: sc[0].scale.y };
    for (let i = 0; i < sc.length - 1; i++) {
      const e = sc[i];
      const next = sc[i + 1];
      const r = noiseRatio(t, e.time, next.time);
      const done = t >= next.time;
      const v = {
        x: e.scale.x + (next.scale.x - e.scale.x) * (done ? 1 : noiseEase(area.isRpe, e.easeTypeX, r, e.easingX)),
        y: e.scale.y + (next.scale.y - e.scale.y) * (done ? 1 : noiseEase(area.isRpe, e.easeTypeY, r, e.easingY)),
      };
      const anchor = noiseWorld(e.anchor, aspect);
      const rel = { x: noiseSafeDiv(v.x, e.scale.x), y: noiseSafeDiv(v.y, e.scale.y) };
      center = {
        x: anchor.x + (center.x - anchor.x) * rel.x,
        y: anchor.y + (center.y - anchor.y) * rel.y,
      };
      scale = v;
      if (t < next.time) break;
    }
  }

  let angle = 0;
  const rot = area.rotateEvents;
  if (rot.length > 0) {
    angle = rot[0].rotation;
    for (let i = 0; i < rot.length - 1; i++) {
      const e = rot[i];
      const next = rot[i + 1];
      const v =
        e.rotation +
        (next.rotation - e.rotation) *
          (t >= next.time ? 1 : noiseEase(area.isRpe, e.easeType, noiseRatio(t, e.time, next.time), e.easing));
      const anchor = noiseWorld(e.anchor, aspect);
      const delta = noiseRotate(
        { x: center.x - anchor.x, y: center.y - anchor.y },
        ((v - e.rotation) * Math.PI) / 180,
      );
      center = { x: anchor.x + delta.x, y: anchor.y + delta.y };
      angle = v;
      if (t < next.time) break;
    }
  }

  const mov = area.moveEvents;
  if (mov.length > 0) {
    let v = { x: mov[0].endPosition.x, y: mov[0].endPosition.y };
    for (let i = 0; i < mov.length - 1; i++) {
      const e = mov[i];
      const next = mov[i + 1];
      const r = noiseRatio(t, e.time, next.time);
      const done = t >= next.time;
      v = {
        x: e.endPosition.x + (next.endPosition.x - e.endPosition.x) * (done ? 1 : noiseEase(area.isRpe, e.easeTypeX, r, e.easingX)),
        y: e.endPosition.y + (next.endPosition.y - e.endPosition.y) * (done ? 1 : noiseEase(area.isRpe, e.easeTypeY, r, e.easingY)),
      };
      if (t < next.time) break;
    }
    const w = noiseWorld(v, aspect);
    center = { x: center.x + (w.x - base.x), y: center.y + (w.y - base.y) };
  }

  return {
    center,
    size: { x: Math.abs((hi.x - lo.x) * scale.x), y: Math.abs((hi.y - lo.y) * scale.y) },
    angle: (angle * Math.PI) / 180,
  };
}

function noiseContains(area: NoiseArea, pt: NoisePoint, pose: NoisePose, adjusted: boolean): boolean {
  if (Math.abs(pose.size.x) < 1e-4 || Math.abs(pose.size.y) < 1e-4) return false;
  const d = noiseRotate({ x: pt.x - pose.center.x, y: pt.y - pose.center.y }, -pose.angle);
  const local = { x: d.x / pose.size.x, y: d.y / pose.size.y };
  const sign = area.isSubtract ? 1 : -1;
  const half = adjusted
    ? {
        x: 0.5 + Math.min(0.3 / Math.abs(pose.size.x), 0.25) * sign,
        y: 0.5 + Math.min(0.3 / Math.abs(pose.size.y), 0.25) * sign,
      }
    : { x: 0.5, y: 0.5 };
  return Math.abs(local.x) <= half.x && Math.abs(local.y) <= half.y;
}

/**
 * Full ported NoiseBlocks WebGL renderer:
 * - Exact 3-state pipeline: Ready (layer 1), Disabled (layer 0), Active (layer 3)
 * - Exact CPU `_DisplaceMap` ragged-edge warp (`warpNoiseCoverage`)
 * - Exact `xor` parity subtraction for `isSubtract` / `isInvert`
 * - Touch-proximity crimson outer glow & hover shine
 */
export class NoiseAreaRenderer {
  private readonly batcher: GL2Batcher;
  private noiseCanvas: HTMLCanvasElement | null = null;
  private noiseGl: WebGLRenderingContext | null = null;
  private quad: WebGLBuffer | null = null;
  private program: WebGLProgram | null = null;
  private uniforms = new Map<string, WebGLUniformLocation | null>();
  private textures: Array<WebGLTexture | null> = [null, null, null, null, null, null];
  private fallback = false;

  private displaceCpu: { size: number; lum: Uint8Array } | null = null;
  private unionCanvas = document.createElement('canvas');
  private subCanvas = document.createElement('canvas');
  private maskCanvas = document.createElement('canvas');
  private compositeTex: GLTexture | null = null;

  public lastActiveCount = 0;

  constructor(batcher: GL2Batcher) {
    this.batcher = batcher;
  }

  private ensure(): boolean {
    if (this.noiseGl != null) return true;
    if (this.fallback) return false;

    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    const gl = canvas.getContext('webgl', {
      premultipliedAlpha: true,
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl) {
      this.fallback = true;
      return false;
    }

    const compile = (type: number, source: string): WebGLShader | null => {
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, source);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.warn('[NoiseAreaRenderer] shader compile failed:', gl.getShaderInfoLog(sh));
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    };

    const vs = compile(gl.VERTEX_SHADER, VERT_BLOCK);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC.replace('#version 100', SHADER_PREFIX));
    if (!vs || !fs) {
      this.fallback = true;
      return false;
    }

    const program = gl.createProgram();
    if (!program) {
      this.fallback = true;
      return false;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn('[NoiseAreaRenderer] link failed:', gl.getProgramInfoLog(program));
      this.fallback = true;
      return false;
    }

    this.noiseCanvas = canvas;
    this.noiseGl = gl;
    this.program = program;

    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(program, i);
      if (!info) continue;
      this.uniforms.set(info.name.replace(/\[0\]$/, ''), gl.getUniformLocation(program, info.name));
    }

    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const images = [NOISE_DISPLACE_SRC, NOISE_SPARK_SRC, NOISE_TEXTURE_SRC];
    for (let i = 0; i < 3; i++) {
      const tex = gl.createTexture();
      this.textures[i === 0 ? 3 : i === 1 ? 4 : 5] = tex;
      const img = new Image();
      img.onload = () => {
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
        // Also decode CPU luminance copy of _DisplaceMap for exact ragged-edge warp
        if (i === 0) {
          const c = document.createElement('canvas');
          c.width = img.width;
          c.height = img.height;
          const cx = c.getContext('2d', { willReadFrequently: true });
          if (cx) {
            cx.drawImage(img, 0, 0);
            const d = cx.getImageData(0, 0, c.width, c.height).data;
            const lum = new Uint8Array(c.width * c.height);
            for (let k = 0; k < lum.length; k++) lum[k] = d[k * 4];
            this.displaceCpu = { size: c.width, lum };
          }
        }
      };
      img.src = images[i];
    }

    this.textures[0] = gl.createTexture();
    this.textures[1] = gl.createTexture();
    const blank = gl.createTexture();
    this.textures[2] = blank;
    gl.bindTexture(gl.TEXTURE_2D, blank);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return true;
  }

  private sampleDisplace(u: number, v: number): number {
    const tex = this.displaceCpu;
    if (!tex) return 0.5;
    const n = tex.size;
    const x = u * n;
    const y = v * n;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const wrap = (i: number) => ((i % n) + n) % n;
    const xa = wrap(x0);
    const xb = wrap(x0 + 1);
    const ya = wrap(y0);
    const yb = wrap(y0 + 1);
    const lum = tex.lum;
    const v00 = lum[ya * n + xa];
    const v10 = lum[ya * n + xb];
    const v01 = lum[yb * n + xa];
    const v11 = lum[yb * n + xb];
    return (v00 + (v10 - v00) * fx + (v01 + (v11 - v01) * fx - (v00 + (v10 - v00) * fx)) * fy) / 255;
  }

  private buildGroupMask(
    areas: NoiseArea[],
    phase: NoisePhase,
    time: number,
    maskW: number,
    maskH: number,
    aspect: number,
    warp: boolean,
    alphaChannel: boolean,
  ): boolean {
    const prep = (c: HTMLCanvasElement) => {
      if (c.width !== maskW || c.height !== maskH) {
        c.width = maskW;
        c.height = maskH;
      }
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, maskW, maskH);
      return ctx;
    };

    const uCtx = prep(this.unionCanvas);
    const sCtx = prep(this.subCanvas);
    const mCtx = prep(this.maskCanvas);

    let drawn = 0;
    let subDrawn = 0;
    for (let i = 0; i < areas.length; i++) {
      const a = areas[i];
      if (noisePhaseAt(a, time) !== phase) continue;
      const pose = evalNoisePose(a, time, aspect);
      if (pose.size.x < 1e-4 || pose.size.y < 1e-4) continue;
      const rawW = (pose.size.x / (10 * aspect)) * maskW;
      const rawH = (pose.size.y / 10) * maskH;
      if (rawW < 0.3 || rawH < 0.3) continue;
      const pw = Math.max(2, rawW);
      const ph = Math.max(2, rawH);
      const px = (pose.center.x / (10 * aspect) + 0.5) * maskW;
      const py = (0.5 - pose.center.y / 10) * maskH;

      const target = a.isSubtract ? sCtx : uCtx;
      target.globalCompositeOperation = a.isSubtract ? (subDrawn === 0 ? 'copy' : 'xor') : 'source-over';
      target.fillStyle = '#fff';
      if (Math.abs(pose.angle) < 1e-4) {
        // For additive areas, floor(min) / ceil(max) guarantees touching rects NEVER leave a 1px float rounding gap
        const x0 = a.isSubtract ? Math.round(px - pw * 0.5) : Math.floor(px - pw * 0.5);
        const y0 = a.isSubtract ? Math.round(py - ph * 0.5) : Math.floor(py - ph * 0.5);
        const x1 = Math.max(x0 + 1, a.isSubtract ? Math.round(px + pw * 0.5) : Math.ceil(px + pw * 0.5));
        const y1 = Math.max(y0 + 1, a.isSubtract ? Math.round(py + ph * 0.5) : Math.ceil(py + ph * 0.5));
        target.fillRect(x0, y0, x1 - x0, y1 - y0);
      } else {
        target.save();
        target.translate(px, py);
        target.rotate(-pose.angle);
        target.fillRect(-pw * 0.5, -ph * 0.5, pw, ph);
        target.restore();
      }
      if (a.isSubtract) subDrawn++;
      else drawn++;
      if (drawn + subDrawn > 4000) break;
    }

    if (drawn === 0 && subDrawn === 0) return false;
    if (subDrawn > 0) {
      uCtx.globalCompositeOperation = 'xor';
      uCtx.drawImage(this.subCanvas, 0, 0);
    }

    const base = uCtx.getImageData(0, 0, maskW, maskH).data;
    const out = mCtx.createImageData(maskW, maskH);
    const dst = out.data;

    if (warp && this.displaceCpu) {
      const bt = (time / 20) * 2.59;
      const dirX = 0.70710678;
      const dirY = 0.70710678;
      const perpX = -dirY;
      const perpY = dirX;
      const stx = 2.13;
      const sty = 1.02;
      const strength = 0.1;
      for (let y = 0; y < maskH; y++) {
        const v = (y + 0.5) / maskH;
        for (let x = 0; x < maskW; x++) {
          const u = (x + 0.5) / maskW;
          const n1 = this.sampleDisplace(u * stx + dirX * bt, v * sty + dirY * bt) - 0.5;
          const n2 = this.sampleDisplace(u * stx + perpX * bt, v * sty + perpY * bt) - 0.5;
          let sx = Math.round((u + (dirX * n1 + perpX * n2) * strength) * maskW - 0.5);
          let sy = Math.round((v + (dirY * n1 + perpY * n2) * strength) * maskH - 0.5);
          if (sx < 0) sx = 0; else if (sx >= maskW) sx = maskW - 1;
          if (sy < 0) sy = 0; else if (sy >= maskH) sy = maskH - 1;
          // Binary coverage threshold eliminates Canvas2D anti-aliasing seam artifacts inside merged areas
          const aVal = base[(sy * maskW + sx) * 4 + 3] >= 128 ? 255 : 0;
          const idx = (y * maskW + x) * 4;
          if (alphaChannel) {
            dst[idx + 3] = aVal;
          } else {
            dst[idx] = aVal;
            dst[idx + 3] = 255;
          }
        }
      }
    } else {
      for (let i = 0; i < maskW * maskH; i++) {
        const aVal = base[i * 4 + 3] >= 128 ? 255 : 0;
        const idx = i * 4;
        if (alphaChannel) {
          dst[idx + 3] = aVal;
        } else {
          dst[idx] = aVal;
          dst[idx + 3] = 255;
        }
      }
    }
    mCtx.putImageData(out, 0, 0);
    return true;
  }

  private renderPass(
    mainCanvas: HTMLCanvasElement,
    maskW: number,
    maskH: number,
    time: number,
    lowPerf: boolean,
    noDistortion: boolean,
    layer: number,
    touches: NoiseTouchPoint[],
  ): void {
    const gl = this.noiseGl!;
    const canvas = this.noiseCanvas!;
    const sourceW = mainCanvas.width;
    const sourceH = mainCanvas.height;
    const maxW = lowPerf ? 512 : 1024;
    const scale = Math.min(1, maxW / Math.max(1, sourceW));
    const width = Math.max(1, Math.round(sourceW * scale));
    const height = Math.max(1, Math.round(sourceH * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.bindTexture(gl.TEXTURE_2D, this.textures[0]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mainCanvas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindTexture(gl.TEXTURE_2D, this.textures[1]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.maskCanvas);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.useProgram(this.program!);
    for (const [k, v] of Object.entries(BASE_FLOATS)) this.u1f(k, v);
    const bgRatio = width / Math.max(1920, sourceW);
    this.u1f('_BackgroundPixelScale', Math.max(2.0, BASE_FLOATS._BackgroundPixelScale * bgRatio));
    this.u1f('_RemoveDistortion', noDistortion ? 1 : 0);
    for (const [k, v] of Object.entries(BASE_COLORS)) this.u4f(k, v);
    this.u3f('_SparkTint', SPARK_TINT);
    this.u3f('uDisabledSparkTint', DISABLED_SPARK_TINT);
    this.u4f('uUnityTime', [time / 20, time, time * 2, time * 3]);
    this.u4f('_ScreenParams', [width, height, 1 + 1 / width, 1 + 1 / height]);
    this.u4f('_EffectRT_TexelSize', [1 / maskW, 1 / maskH, maskW * 2, maskH * 2]);
    const layerLoc = this.uniforms.get('uLayer');
    if (layerLoc) gl.uniform1i(layerLoc, layer);
    this.u1f('uClipHalfWidth', 1);

    const touchList = touches.slice(0, 10);
    const tcLoc = this.uniforms.get('_TouchPosCount');
    if (tcLoc) gl.uniform1i(tcLoc, touchList.length);
    const tpLoc = gl.getUniformLocation(this.program!, '_TouchPos[0]');
    if (tpLoc) {
      const buf = new Float32Array(20);
      for (let i = 0; i < touchList.length; i++) {
        buf[i * 2] = touchList[i].x;
        buf[i * 2 + 1] = touchList[i].y;
      }
      gl.uniform2fv(tpLoc, buf);
    }
    const tsLoc = gl.getUniformLocation(this.program!, '_TouchScale[0]');
    if (tsLoc) {
      const buf = new Float32Array(10);
      for (let i = 0; i < touchList.length; i++) buf[i] = touchList[i].scale ?? 1;
      gl.uniform1fv(tsLoc, buf);
    }

    const bindTex = (unit: number, idx: number, name: string) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[idx]);
      const loc = this.uniforms.get(name);
      if (loc) gl.uniform1i(loc, unit);
    };
    bindTex(0, 3, 'uDisplaceTex');
    bindTex(1, 4, 'uSparkTex');
    bindTex(2, 1, 'uMasks');
    bindTex(3, 0, 'uScene');
    bindTex(4, 2, 'uAuxMasks');
    bindTex(5, 5, 'uNoiseTex');

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    const posLoc = gl.getAttribLocation(this.program!, 'aPos');
    if (posLoc >= 0) {
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Upload noiseCanvas (which is premultiplied-alpha WebGL) -> browser texImage2D un-premultiplies
    // to straight alpha, so composite with standard SRC_ALPHA, ONE_MINUS_SRC_ALPHA!
    if (!this.compositeTex) {
      this.compositeTex = this.batcher.createTexture(canvas);
    } else {
      this.batcher.updateTexture(this.compositeTex, canvas);
    }
    const mgl = this.batcher.gl;
    mgl.blendFuncSeparate(mgl.SRC_ALPHA, mgl.ONE_MINUS_SRC_ALPHA, mgl.ONE, mgl.ONE_MINUS_SRC_ALPHA);
    this.batcher.begin(1, 1, null);
    this.batcher.drawTransformedRect(this.compositeTex.tex, 0, 0, 1, 0, -1, -1, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1);
    this.batcher.end();
  }

  public render(
    areas: NoiseArea[],
    time: number,
    lowPerf: boolean,
    noDistortion = false,
    touches: NoiseTouchPoint[] = [],
  ): void {
    this.lastActiveCount = 0;
    if (areas.length === 0 && touches.length === 0) return;

    // Quick visibility count
    let visCount = 0;
    for (let i = 0; i < areas.length; i++) {
      const a = areas[i];
      if (time >= a.appearTime && time < a.disappearTime) visCount++;
    }
    this.lastActiveCount = visCount;
    if (visCount === 0 && touches.length === 0) return;
    if (!this.ensure() || !this.noiseGl || !this.noiseCanvas || !this.program) return;

    const mainCanvas = this.batcher.gl.canvas as HTMLCanvasElement;
    const sourceW = mainCanvas.width;
    const sourceH = mainCanvas.height;
    if (sourceW <= 0 || sourceH <= 0) return;
    const aspect = sourceW / sourceH;
    // High-density mosaic mask (~360..480px wide in standard mode, ~240..280px in lowPerf):
    // Prevents thin BadApple scanlines from sub-pixel flickering and gives crisp fine ragged edges!
    const targetMaskW = lowPerf ? Math.min(280, Math.round(sourceW / 5)) : Math.min(480, Math.round(sourceW / 3));
    const maskW = Math.max(64, targetMaskW);
    const maskH = Math.max(36, Math.round(maskW / Math.max(0.2, aspect)));

    // Pass 1: Ready (pre-flash before enable, layer = 1, no warp)
    if (this.buildGroupMask(areas, 'ready', time, maskW, maskH, aspect, false, false)) {
      this.renderPass(mainCanvas, maskW, maskH, time, lowPerf, noDistortion, 1, []);
    }

    // Pass 2: Disabled (inactive visible areas, layer = 0, alpha channel)
    if (this.buildGroupMask(areas, 'disabled', time, maskW, maskH, aspect, false, true)) {
      this.renderPass(mainCanvas, maskW, maskH, time, lowPerf, noDistortion, 0, []);
    }

    // Pass 3: Active (full ragged warp + sparks + touch-proximity outer glow, layer = 3)
    if (this.buildGroupMask(areas, 'active', time, maskW, maskH, aspect, true, false)) {
      this.renderPass(mainCanvas, maskW, maskH, time, lowPerf, noDistortion, 3, touches);
    } else if (touches.length > 0) {
      // Finger still held inside a NoiseArea that just vanished: keep touch glow alive
      const ctx = this.maskCanvas.getContext('2d');
      if (ctx) {
        this.maskCanvas.width = 4;
        this.maskCanvas.height = 4;
        ctx.clearRect(0, 0, 4, 4);
      }
      this.renderPass(mainCanvas, 4, 4, time, lowPerf, noDistortion, 3, touches);
    }
  }

  private u1f(name: string, val: number): void {
    const loc = this.uniforms.get(name);
    if (loc && this.noiseGl) this.noiseGl.uniform1f(loc, val);
  }
  private u3f(name: string, val: number[]): void {
    const loc = this.uniforms.get(name);
    if (loc && this.noiseGl) this.noiseGl.uniform3f(loc, val[0], val[1], val[2]);
  }
  private u4f(name: string, val: number[]): void {
    const loc = this.uniforms.get(name);
    if (loc && this.noiseGl) this.noiseGl.uniform4f(loc, val[0], val[1], val[2], val[3]);
  }

  public destroy(): void {
    this.batcher.deleteTexture(this.compositeTex);
    this.compositeTex = null;
    if (this.noiseGl) {
      for (const t of this.textures) if (t) this.noiseGl.deleteTexture(t);
      if (this.quad) this.noiseGl.deleteBuffer(this.quad);
      if (this.program) this.noiseGl.deleteProgram(this.program);
      this.noiseGl = null;
    }
    this.noiseCanvas = null;
  }
}

/**
 * Exact spatial hit-blocking check (Phira-AD parity + 0.3 world-unit edge tolerance).
 */
export function isPointBlockedByNoise(
  areas: NoiseArea[],
  time: number,
  nx: number,
  ny: number,
  aspect = 16 / 9,
): boolean {
  if (areas.length === 0) return false;
  const pt: NoisePoint = { x: nx * 5 * aspect, y: ny * 5 };

  const zoneBlocked = (adjusted: boolean): boolean => {
    const layers = new Map<number, { normal: boolean; invert: number }>();
    for (let i = 0; i < areas.length; i++) {
      const a = areas[i];
      if (noisePhaseAt(a, time) !== 'active') continue;
      const pose = evalNoisePose(a, time, aspect);
      if (!noiseContains(a, pt, pose, adjusted)) continue;
      let rec = layers.get(a.layer);
      if (!rec) {
        rec = { normal: false, invert: 0 };
        layers.set(a.layer, rec);
      }
      if (a.isSubtract) rec.invert++;
      else rec.normal = true;
    }
    for (const rec of layers.values()) {
      const inverted = rec.invert % 2 === 1;
      if (rec.normal !== inverted) return true;
    }
    return false;
  };

  return zoneBlocked(false) && zoneBlocked(true);
}
