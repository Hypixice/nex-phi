import {
  evalControlCurve,
  evalNumberLayers,
  evalNumberTrack,
  evalRgbTrack,
  evalTextTrack,
} from '../core/anim.ts';
import {
  JudgeStatus,
  NoteKind,
  type AttachUITarget,
  type Chart,
  type JudgeLine,
  type Note,
  type PlayConfig,
  type RGBA,
} from '../core/types.ts';
import type { ResourcePackAssets } from '../resource/pack.ts';
import { GL2Batcher, type GLTexture } from './gl.ts';
import { NoiseAreaRenderer, type NoiseTouchPoint } from './noise.ts';
import { PostFxManager } from './postfx.ts';

/**
 * 1 height unit = 120 RPE pixels = 120 / 450 = 4/15 of half-stage height (in [-1, 1] y space).
 */
const HEIGHT_UNIT_Y = 120 / 450;
const WHITE_RGB: readonly [number, number, number] = [1, 1, 1];

export interface LineWorldPose {
  x: number;
  y: number;
  rot: number;
  cos: number;
  sin: number;
  alpha: number;
  scaleX: number;
  scaleY: number;
  color: readonly [number, number, number];
}

export interface HitFxParticle {
  x: number;
  y: number;
  rot: number;
  startTime: number;
  color: RGBA;
  seed: number;
}

export interface BadNoteEffect {
  x: number;
  y: number;
  rot: number;
  startTime: number;
  size: number;
  highlight: boolean;
}

interface TextCacheEntry {
  text: string;
  tex: GLTexture;
}

interface PaintCanvasEntry {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  tex: GLTexture;
  hasPaint: boolean;
  prevX: number;
  prevY: number;
  hasPrev: boolean;
}

/**
 * Phira-aligned WebGL2 Chart Renderer.
 * - Hierarchical parent-child line transforms evaluated dynamically (no O(N^2) father baking!).
 * - Single-texture WebGL2 UV-sliced Holds -> ZERO Canvas2D seams and ZERO overlap lines.
 * - Negative-length decorative Holds (`top < bottom`) render upright head + tail without inverted body.
 * - Native GLSL `extra.json` PostFX + Noise Area shader support.
 */
export class ChartRenderer {
  public readonly batcher: GL2Batcher;
  public readonly postFx: PostFxManager;
  public readonly noiseRenderer: NoiseAreaRenderer;

  private pack: ResourcePackAssets;
  private texClick!: GLTexture;
  private texClickMH!: GLTexture;
  private texDrag!: GLTexture;
  private texDragMH!: GLTexture;
  private texFlick!: GLTexture;
  private texFlickMH!: GLTexture;
  private texHold!: GLTexture;
  private texHoldMH!: GLTexture;
  private texHitFx!: GLTexture;

  private bgTex: GLTexture | null = null;
  private customTextures = new Map<string, GLTexture>();
  private textTextures = new Map<number, TextCacheEntry>();
  private textScratchCanvas: HTMLCanvasElement | null = null;
  private paintStates = new Map<number, PaintCanvasEntry>();
  private lastRenderTime = -1e9;
  private videoElements = new Map<string, { el: HTMLVideoElement; tex: GLTexture | null }>();
  private fontFamily = '"Phigros", "Noto Sans SC", system-ui, sans-serif';

  private linePoses: LineWorldPose[] = [];
  private poseComputed: Uint8Array = new Uint8Array(0);
  private sortedLineOrder: number[] = [];
  private lineHolds: Note[][] = [];
  private linePoints: Note[][] = [];
  private linePointCursors: Int32Array = new Int32Array(0);
  private lineHasControls: Uint8Array = new Uint8Array(0);
  private lineHeights: Float64Array = new Float64Array(0);
  // 8 reusable texture buckets (0:Hold, 1:HoldMH, 2:Tap, 3:TapMH, 4:Drag, 5:DragMH, 6:Flick, 7:FlickMH)
  private readonly noteBucketLines: number[][] = Array.from({ length: 8 }, () => []);
  private readonly noteBucketNotes: Note[][] = Array.from({ length: 8 }, () => []);
  private uiTransforms = new Map<AttachUITarget, LineWorldPose>();

  public hitEffects: HitFxParticle[] = [];
  public badEffects: BadNoteEffect[] = [];

  constructor(canvas: HTMLCanvasElement, initialPack: ResourcePackAssets, antialias = true) {
    this.batcher = new GL2Batcher(canvas, antialias);
    this.postFx = new PostFxManager(this.batcher);
    this.noiseRenderer = new NoiseAreaRenderer(this.batcher);
    this.pack = initialPack;
    this.uploadPackTextures(initialPack);
  }

  public setResourcePack(pack: ResourcePackAssets): void {
    this.deletePackTextures();
    this.pack = pack;
    this.uploadPackTextures(pack);
  }

  private uploadPackTextures(pack: ResourcePackAssets): void {
    this.texClick = this.batcher.createTexture(pack.click);
    this.texClickMH = this.batcher.createTexture(pack.clickMH);
    this.texDrag = this.batcher.createTexture(pack.drag);
    this.texDragMH = this.batcher.createTexture(pack.dragMH);
    this.texFlick = this.batcher.createTexture(pack.flick);
    this.texFlickMH = this.batcher.createTexture(pack.flickMH);
    this.texHold = this.batcher.createTexture(pack.hold);
    this.texHoldMH = this.batcher.createTexture(pack.holdMH);
    this.texHitFx = this.batcher.createTexture(pack.hitFx);
  }

  private deletePackTextures(): void {
    this.batcher.deleteTexture(this.texClick);
    this.batcher.deleteTexture(this.texClickMH);
    this.batcher.deleteTexture(this.texDrag);
    this.batcher.deleteTexture(this.texDragMH);
    this.batcher.deleteTexture(this.texFlick);
    this.batcher.deleteTexture(this.texFlickMH);
    this.batcher.deleteTexture(this.texHold);
    this.batcher.deleteTexture(this.texHoldMH);
    this.batcher.deleteTexture(this.texHitFx);
  }

  public async setBackgroundBlob(blob: Blob | null, blur = true): Promise<void> {
    this.batcher.deleteTexture(this.bgTex);
    this.bgTex = null;
    if (!blob) return;
    let bmp: ImageBitmap | null = null;
    try {
      // Downscale oversized 4K+ backgrounds during decode when blurring to avoid memory spikes
      bmp = blur
        ? await createImageBitmap(blob, { resizeWidth: 960, resizeQuality: 'medium' }).catch(() =>
            createImageBitmap(blob),
          )
        : await createImageBitmap(blob);
    } catch {
      return;
    }
    if (!bmp) return;
    if (blur) {
      // Pre-blur once on offscreen canvas with Phigros-style silky high Gaussian blur (zero per-frame cost)
      const c = document.createElement('canvas');
      const w = Math.min(960, bmp.width);
      const h = Math.max(1, Math.round((bmp.height / bmp.width) * w));
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d')!;
      ctx.filter = 'blur(38px)';
      ctx.drawImage(bmp, -64, -64, w + 128, h + 128);
      this.bgTex = this.batcher.createTexture(c);
    } else {
      this.bgTex = this.batcher.createTexture(bmp);
    }
    bmp.close();
  }

  public async loadChartAssets(
    chart: Chart,
    images: Map<string, Blob>,
    shaders: Map<string, string>,
    videos: Map<string, Blob>,
  ): Promise<void> {
    this.clearChartAssets();

    // Sort lines by (zOrder, index)
    this.sortedLineOrder = chart.lines
      .map((l) => l.index)
      .sort((a, b) => chart.lines[a].zOrder - chart.lines[b].zOrder || a - b);

    this.linePoses = new Array(chart.lines.length);
    this.lineHolds = new Array(chart.lines.length);
    this.linePoints = new Array(chart.lines.length);
    this.linePointCursors = new Int32Array(chart.lines.length);
    this.lineHasControls = new Uint8Array(chart.lines.length);
    this.lineHeights = new Float64Array(chart.lines.length);
    for (let i = 0; i < chart.lines.length; i++) {
      const line = chart.lines[i];
      this.linePoses[i] = {
        x: 0,
        y: 0,
        rot: 0,
        cos: 1,
        sin: 0,
        alpha: 1,
        scaleX: 1,
        scaleY: 1,
        color: WHITE_RGB,
      };
      const holds: Note[] = [];
      const points: Note[] = [];
      for (let j = 0; j < line.notes.length; j++) {
        const n = line.notes[j];
        if (n.kind === NoteKind.Hold) holds.push(n);
        else points.push(n);
      }
      this.lineHolds[i] = holds;
      this.linePoints[i] = points;
      this.lineHasControls[i] =
        (line.alphaControl?.length ?? 0) > 0 ||
        (line.yControl?.length ?? 0) > 0 ||
        (line.posControl?.length ?? 0) > 0 ||
        (line.sizeControl?.length ?? 0) > 0 ||
        (line.skewControl?.length ?? 0) > 0
          ? 1
          : 0;
    }
    this.poseComputed = new Uint8Array(chart.lines.length);

    // Load only textures actually referenced by chart lines (never waste memory on unused assets)
    const needed = new Set<string>();
    for (const line of chart.lines) {
      if (line.kind.type === 'texture' || line.kind.type === 'gif') {
        needed.add(line.kind.imageName);
      }
    }

    const decodeJobs: Promise<void>[] = [];
    for (const name of needed) {
      const blob = images.get(name) ?? images.get(name.toLowerCase());
      if (!blob) continue;
      decodeJobs.push(
        createImageBitmap(blob, { premultiplyAlpha: 'none' })
          .then((bmp) => {
            const tex = this.batcher.createTexture(bmp);
            this.customTextures.set(name, tex);
            this.customTextures.set(name.toLowerCase(), tex);
            bmp.close();
          })
          .catch(() => {
            // Ignore undecodable custom image gracefully
          }),
      );
    }
    await Promise.all(decodeJobs);

    // Pre-warm all uploaded chart textures on GPU during loading so large images never stall mid-song
    if (this.customTextures.size > 0) {
      const gl = this.batcher.gl;
      this.batcher.begin(1, 1, null);
      const warmed = new Set<GLTexture>();
      for (const tex of this.customTextures.values()) {
        if (warmed.has(tex)) continue;
        warmed.add(tex);
        this.batcher.drawTransformedRect(tex.tex, -2, -2, 1, 0, 0, 0, 0.01, 0.01, 0, 0, 1, 1, 1, 1, 1, 0.01);
      }
      this.batcher.end();
      gl.finish();
    }

    // Register custom GLSL shaders for extra.json
    this.postFx.registerCustomShaders(shaders);

    // Prepare video elements for extra.json
    for (const v of chart.videos) {
      const blob = videos.get(v.path) ?? videos.get(v.path.split('/').pop() ?? v.path);
      if (!blob) continue;
      const el = document.createElement('video');
      el.src = URL.createObjectURL(blob);
      el.muted = true;
      el.playsInline = true;
      el.preload = 'auto';
      this.videoElements.set(v.path, { el, tex: null });
    }
  }

  public clearChartAssets(): void {
    const seen = new Set<GLTexture>();
    for (const tex of this.customTextures.values()) {
      if (!seen.has(tex)) {
        seen.add(tex);
        this.batcher.deleteTexture(tex);
      }
    }
    this.customTextures.clear();
    for (const entry of this.textTextures.values()) {
      this.batcher.deleteTexture(entry.tex);
    }
    this.textTextures.clear();
    for (const entry of this.paintStates.values()) {
      this.batcher.deleteTexture(entry.tex);
    }
    this.paintStates.clear();
    this.lastRenderTime = -1e9;
    for (const v of this.videoElements.values()) {
      v.el.pause();
      URL.revokeObjectURL(v.el.src);
      this.batcher.deleteTexture(v.tex);
    }
    this.videoElements.clear();
    this.postFx.clearCustomShaders();
    this.hitEffects.length = 0;
    this.badEffects.length = 0;
  }

  public setFontFamily(family: string): void {
    this.fontFamily = family;
    for (const entry of this.textTextures.values()) {
      this.batcher.deleteTexture(entry.tex);
    }
    this.textTextures.clear();
    for (const entry of this.paintStates.values()) {
      this.batcher.deleteTexture(entry.tex);
    }
    this.paintStates.clear();
    this.lastRenderTime = -1e9;
  }

  public spawnHitFx(
    x: number,
    y: number,
    rot: number,
    time: number,
    perfect: boolean,
    tintOverride?: readonly [number, number, number],
  ): void {
    const base = perfect ? this.pack.info.colorPerfect : this.pack.info.colorGood;
    const color: RGBA = tintOverride ? [tintOverride[0], tintOverride[1], tintOverride[2], base[3]] : base;
    this.hitEffects.push({
      x,
      y,
      rot: this.pack.info.hitFxRotate ? rot : 0,
      startTime: time,
      color,
      seed: Math.random() * 1000,
    });
  }

  public spawnBadEffect(x: number, y: number, rot: number, time: number, size: number, highlight: boolean): void {
    this.badEffects.push({ x, y, rot, startTime: time, size, highlight });
  }

  public getAttachedUIPose(target: AttachUITarget): LineWorldPose | undefined {
    return this.uiTransforms.get(target);
  }

  public hasAttachedUI(): boolean {
    return this.uiTransforms.size > 0;
  }

  public getLineWorldPose(index: number): LineWorldPose | undefined {
    return this.linePoses[index];
  }

  /**
   * Evaluate hierarchical world pose for line `idx` with cycle protection.
   * Coordinates are in normalized [-1, 1] x [-1, 1] stage space; rotation is CCW radians.
   */
  private computeLinePose(chart: Chart, idx: number, time: number, aspect: number): LineWorldPose {
    if (this.poseComputed[idx] === 2) {
      return this.linePoses[idx];
    }
    // Cycle guard
    if (this.poseComputed[idx] === 1) {
      return this.linePoses[idx];
    }
    this.poseComputed[idx] = 1;

    const line = chart.lines[idx];
    const lx = evalNumberLayers(line.moveX, time, 0);
    const ly = evalNumberLayers(line.moveY, time, 0);
    const lrot = evalNumberLayers(line.rotate, time, 0);
    const lalpha = evalNumberLayers(line.alpha, time, 1);
    const sx = evalNumberTrack(line.scaleX, time);
    const sy = evalNumberTrack(line.scaleY, time);

    let wx = lx;
    let wy = ly;
    let wrot = lrot;

    if (line.parentIndex >= 0 && line.parentIndex < chart.lines.length && line.parentIndex !== idx) {
      const parent = this.computeLinePose(chart, line.parentIndex, time, aspect);
      // Transform local offset (lx, ly) into parent's rotated frame (preserving stage aspect!)
      const px = lx * aspect;
      const py = ly;
      const rx = px * parent.cos - py * parent.sin;
      const ry = px * parent.sin + py * parent.cos;
      wx = parent.x + rx / aspect;
      wy = parent.y + ry;
      if (line.rotateWithParent) {
        wrot = parent.rot + lrot;
      }
    }

    const pose = this.linePoses[idx];
    pose.x = wx;
    pose.y = wy;
    pose.rot = wrot;
    pose.cos = Math.cos(wrot);
    pose.sin = Math.sin(wrot);
    pose.alpha = lalpha;
    pose.scaleX = sx;
    pose.scaleY = sy;
    pose.color = line.color.keyframes.length > 0 ? evalRgbTrack(line.color, time) : WHITE_RGB;

    this.poseComputed[idx] = 2;
    return pose;
  }

  private getTextTexture(lineIndex: number, text: string): GLTexture {
    const cached = this.textTextures.get(lineIndex);
    if (cached && cached.text === text) {
      return cached.tex;
    }

    const lines = text.split('\n');
    // Render at 2x supersampled 72px (mapped /900 -> ~36 RPE px tall, matching Phira/RPE 50-RPE-Y line spacing)
    const fontSize = 72;
    const lineHeight = fontSize * 1.18;
    const c = this.textScratchCanvas ?? (this.textScratchCanvas = document.createElement('canvas'));
    const ctx = c.getContext('2d')!;
    ctx.font = `${fontSize}px ${this.fontFamily}`;

    let maxW = 16;
    for (const ln of lines) {
      const m = ctx.measureText(ln);
      if (m.width > maxW) maxW = m.width;
    }
    const w = Math.min(2048, Math.ceil(maxW + 20));
    const h = Math.min(1024, Math.ceil(lines.length * lineHeight + 16));
    c.width = w;
    c.height = h;

    ctx.clearRect(0, 0, w, h);
    ctx.font = `${fontSize}px ${this.fontFamily}`;
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i], w * 0.5, 8 + (i + 0.5) * lineHeight);
    }

    if (cached && cached.tex.width === w && cached.tex.height === h) {
      this.batcher.updateTexture(cached.tex, c);
      cached.text = text;
      return cached.tex;
    }
    if (cached) {
      this.batcher.deleteTexture(cached.tex);
    }
    const tex = this.batcher.createTexture(c);
    this.textTextures.set(lineIndex, { text, tex });
    return tex;
  }

  /** Precompute all judge line world poses (used before judgement so hitsounds & HitFX fire with 0-frame lag). */
  public prepareLinePoses(chart: Chart, time: number, aspect: number): void {
    this.poseComputed.fill(0);
    this.uiTransforms.clear();
    for (let i = 0; i < chart.lines.length; i++) {
      const pose = this.computeLinePose(chart, i, time, aspect);
      const ui = chart.lines[i].attachUI;
      if (ui) {
        this.uiTransforms.set(ui, pose);
      }
    }
  }

  /**
   * Render one full frame of the chart.
   */
  public render(
    chart: Chart,
    time: number,
    config: PlayConfig,
    noteStatuses: Uint8Array,
    comboState: 'ap' | 'fc' | 'normal',
    playing: boolean,
    noiseTouches: NoiseTouchPoint[] = [],
    posesPrepared = false,
  ): void {
    const gl = this.batcher.gl;
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    if (width <= 0 || height <= 0) return;

    const aspect = width / height;
    const hasPostFx =
      config.shaderEnabled &&
      chart.effects.some((ef) => time >= ef.startTime && time <= ef.endTime);

    let fboA = null;
    let fboB = null;
    if (hasPostFx) {
      [fboA, fboB] = this.batcher.ensurePingPong(width, height);
    }

    const flipX = config.flip === 'x' || config.flip === 'xy' ? -1 : 1;
    const flipY = config.flip === 'y' || config.flip === 'xy' ? -1 : 1;

    // Render scene in isotropic world coordinates: x in [-aspect, +aspect], y in [-1, +1]
    this.batcher.begin(flipX / aspect, flipY, fboA);
    gl.clearColor(0.03, 0.035, 0.05, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // 1. Background image (cover fit) + dim
    if (config.backgroundVisible && this.bgTex) {
      const imgAspect = this.bgTex.width / Math.max(1, this.bgTex.height);
      let hw = aspect;
      let hh = 1;
      if (imgAspect > aspect) {
        hw = imgAspect;
      } else {
        hh = aspect / imgAspect;
      }
      const bright = Math.max(0, 1 - config.backgroundDim);
      this.batcher.drawTransformedRect(
        this.bgTex.tex,
        0,
        0,
        1,
        0,
        -hw,
        -hh,
        hw,
        hh,
        0,
        0,
        1,
        1,
        bright,
        bright,
        bright,
        1,
      );
    }

    // 2. extra.json videos
    for (let i = 0; i < chart.videos.length; i++) {
      const vDef = chart.videos[i];
      const entry = this.videoElements.get(vDef.path);
      if (!entry) continue;
      const el = entry.el;
      const vTime = time - vDef.startTime;
      const hasDur = Number.isFinite(el.duration) && el.duration > 0;
      // Stop & hide video before startTime or once it has finished (fixes end-of-video 60fps seek/restart flicker!)
      if (vTime < 0 || (hasDur && vTime >= el.duration - 0.02)) {
        if (!el.paused) el.pause();
        continue;
      }
      const alpha = evalNumberTrack(vDef.alpha, time);
      if (alpha <= 0.01) continue;
      if (el.readyState >= 2) {
        if (!el.seeking && Math.abs(el.currentTime - vTime) > 0.35) {
          el.currentTime = Math.max(0, hasDur ? Math.min(vTime, el.duration - 0.05) : vTime);
        }
        if (playing && el.paused && !el.ended) void el.play().catch(() => {});
        if (!playing && !el.paused) el.pause();

        if (!entry.tex) {
          entry.tex = this.batcher.createTexture(el);
        } else {
          this.batcher.updateTexture(entry.tex, el);
        }
        const dim = evalNumberTrack(vDef.dim, time);
        const br = Math.max(0, 1 - dim);
        this.batcher.drawTransformedRect(
          entry.tex.tex,
          0,
          0,
          1,
          0,
          -aspect,
          -1,
          aspect,
          1,
          0,
          0,
          1,
          1,
          br,
          br,
          br,
          alpha,
        );
      }
    }

    // 3. Compute all line world poses dynamically (O(N)) unless already prepared for this frame's judge pass
    if (!posesPrepared) {
      this.prepareLinePoses(chart, time, aspect);
    }

    // Standard note half-width in isotropic world units (height = 2.0):
    // 0.225 gives ~12.7% screen width at 16:9 (matching Phigros/Phire 1.0x & settings preview)
    const noteHalfW = 0.225 * config.noteScale;

    // Default judge line color based on AP/FC status
    const defaultLineColor: [number, number, number] =
      config.lineColorFeedback && comboState === 'ap'
        ? [1.0, 0.93, 0.62]
        : config.lineColorFeedback && comboState === 'fc'
          ? [0.64, 0.91, 1.0]
          : [1.0, 1.0, 1.0];

    // Clear persistent paint canvases & reset monotonic note cursors on seek backwards / restart
    if (time < this.lastRenderTime - 0.05) {
      this.linePointCursors.fill(0);
      for (const entry of this.paintStates.values()) {
        if (entry.hasPaint) {
          entry.ctx.clearRect(0, 0, entry.canvas.width, entry.canvas.height);
          this.batcher.updateTexture(entry.tex, entry.canvas);
          entry.hasPaint = false;
        }
        entry.hasPrev = false;
      }
    }
    this.lastRenderTime = time;

    // 4. Draw Judge Lines (sorted by zOrder, index)
    for (let oi = 0; oi < this.sortedLineOrder.length; oi++) {
      const li = this.sortedLineOrder[oi];
      const line = chart.lines[li];
      // Lines attached to UI do not render as normal judge bars (Phira convention)
      if (line.attachUI && line.kind.type === 'normal') continue;
      const pose = this.linePoses[li];
      const alpha = Math.max(0, Math.min(1, pose.alpha));
      // Paint lines must evaluate every frame even when alpha is 0 (so paintSize <= 0 clears the canvas!)
      if (line.kind.type !== 'paint' && alpha <= 0.002) continue;

      const wx = pose.x * aspect;
      const wy = pose.y;
      const hasColorEv = line.color.keyframes.length > 0;
      const col = hasColorEv ? evalRgbTrack(line.color, time) : defaultLineColor;

      if (line.kind.type === 'paint') {
        const paintSize = evalNumberTrack(line.paint, time);
        let entry = this.paintStates.get(li);
        if (paintSize <= 0) {
          if (entry && entry.hasPaint) {
            entry.ctx.clearRect(0, 0, entry.canvas.width, entry.canvas.height);
            this.batcher.updateTexture(entry.tex, entry.canvas);
            entry.hasPaint = false;
          }
          if (entry) entry.hasPrev = false;
        } else {
          if (!entry) {
            const pw = 1024;
            const ph = Math.max(256, Math.round(pw / Math.max(0.5, aspect)));
            const canvas = document.createElement('canvas');
            canvas.width = pw;
            canvas.height = ph;
            const ctx = canvas.getContext('2d')!;
            const tex = this.batcher.createTexture(canvas);
            entry = { canvas, ctx, tex, hasPaint: false, prevX: 0, prevY: 0, hasPrev: false };
            this.paintStates.set(li, entry);
          }
          const cw = entry.canvas.width;
          const ch = entry.canvas.height;
          const cx = (pose.x * 0.5 + 0.5) * cw;
          const cy = (0.5 - pose.y * 0.5) * ch;
          const rPx = Math.max(0.5, (paintSize / 1350) * cw);
          const pAlpha = Math.max(0, Math.min(1, alpha * 2.55));
          if (pAlpha > 0.002) {
            const cr = Math.round(col[0] * 255);
            const cg = Math.round(col[1] * 255);
            const cb = Math.round(col[2] * 255);
            const style = `rgba(${cr},${cg},${cb},${pAlpha.toFixed(3)})`;
            const ctx = entry.ctx;
            ctx.fillStyle = style;
            ctx.strokeStyle = style;
            if (entry.hasPrev) {
              const dx = cx - entry.prevX;
              const dy = cy - entry.prevY;
              if (dx * dx + dy * dy > 0.25 && dx * dx + dy * dy < cw * cw * 0.25) {
                ctx.lineWidth = rPx * 2;
                ctx.lineCap = 'round';
                ctx.beginPath();
                ctx.moveTo(entry.prevX, entry.prevY);
                ctx.lineTo(cx, cy);
                ctx.stroke();
              }
            }
            ctx.beginPath();
            ctx.arc(cx, cy, rPx, 0, Math.PI * 2);
            ctx.fill();
            entry.hasPaint = true;
            this.batcher.updateTexture(entry.tex, entry.canvas);
          }
          entry.prevX = cx;
          entry.prevY = cy;
          entry.hasPrev = true;
        }
        if (entry && entry.hasPaint) {
          this.batcher.drawTransformedRect(
            entry.tex.tex,
            0,
            0,
            1,
            0,
            -aspect,
            -1,
            aspect,
            1,
            0,
            0,
            1,
            1,
            1,
            1,
            1,
            1,
          );
        }
      } else if (line.kind.type === 'normal') {
        // Exact RPE/Phire normal line dimensions: 4000 x 7.5 RPE px in 1350x900 space.
        // Rendered with soft-feathered GL_LINEAR lineTex (+25% quad padding for transparent AA fringes)
        // so slow vertical/rotational line motion stays silky sub-pixel smooth even with MSAA off!
        const halfLen = (2000 / 675) * aspect * pose.scaleX;
        const halfThick = (7.5 / 900) * pose.scaleY * (16 / 12.5);
        this.batcher.drawTransformedRect(
          this.batcher.lineTex.tex,
          wx,
          wy,
          pose.cos,
          pose.sin,
          -halfLen,
          -halfThick,
          halfLen,
          halfThick,
          0,
          0,
          1,
          1,
          col[0],
          col[1],
          col[2],
          alpha,
        );
      } else if (line.kind.type === 'text') {
        const txt = evalTextTrack(line.text, time);
        if (txt) {
          const tTex = this.getTextTexture(li, txt);
          // 2x supersampled text canvas -> /900 maps 72px to 36 RPE px tall (exact Phira/RPE text scale)
          const hWorld = (tTex.height / 900) * pose.scaleY;
          const wWorld = (tTex.width / 900) * pose.scaleX;
          const ax = line.anchor[0];
          const ay = line.anchor[1];
          this.batcher.drawTransformedRect(
            tTex.tex,
            wx,
            wy,
            pose.cos,
            pose.sin,
            -wWorld * ax,
            -hWorld * ay,
            wWorld * (1 - ax),
            hWorld * (1 - ay),
            0,
            0,
            1,
            1,
            col[0],
            col[1],
            col[2],
            alpha,
          );
        }
      } else {
        const tex =
          this.customTextures.get(line.kind.imageName) ??
          this.customTextures.get(line.kind.imageName.toLowerCase());
        if (tex) {
          // Exact RPE 1350x900 pixel-to-world mapping (matches normal line scaleX/scaleY & dot alignment)
          const wWorld = (tex.width / 675) * aspect * pose.scaleX;
          const hWorld = (tex.height / 450) * pose.scaleY;
          const ax = line.anchor[0];
          const ay = line.anchor[1];
          const tc = hasColorEv ? col : [1, 1, 1];
          this.batcher.drawTransformedRect(
            tex.tex,
            wx,
            wy,
            pose.cos,
            pose.sin,
            -wWorld * ax,
            -hWorld * ay,
            wWorld * (1 - ax),
            hWorld * (1 - ay),
            0,
            0,
            1,
            1,
            tc[0],
            tc[1],
            tc[2],
            alpha,
          );
        }
      }
    }

    // 5. Collect visible notes into 8 texture buckets (reduces 100+ draw calls/frame down to <= 8!)
    for (let b = 0; b < 8; b++) {
      this.noteBucketLines[b].length = 0;
      this.noteBucketNotes[b].length = 0;
    }

    for (let oi = 0; oi < this.sortedLineOrder.length; oi++) {
      const li = this.sortedLineOrder[oi];
      const line = chart.lines[li];
      const holds = this.lineHolds[li];
      const points = this.linePoints[li];
      if ((!holds || holds.length === 0) && (!points || points.length === 0)) continue;

      const pose = this.linePoses[li];
      // RPE / Phire negative alpha (-1 .. -255) hides both the judge line and all notes on it
      if (pose.alpha < 0) continue;

      this.lineHeights[li] = line.speedTimeline ? line.speedTimeline.heightAt(time) : 0;

      if (holds && holds.length > 0) {
        for (let ni = 0; ni < holds.length; ni++) {
          const note = holds[ni];
          const st = noteStatuses[note.id] ?? JudgeStatus.NotJudged;
          if (!note.fake) {
            if (st === JudgeStatus.Perfect || st === JudgeStatus.Good || st === JudgeStatus.Bad) continue;
            if (time > note.endTime + 0.05) continue;
          } else if (time > note.endTime) {
            continue;
          }
          if (note.time - time > note.visibleTime) continue;
          const b = config.highlightMulti && note.highlight ? 1 : 0;
          this.noteBucketLines[b].push(li);
          this.noteBucketNotes[b].push(note);
        }
      }

      if (points && points.length > 0) {
        let startIdx = this.linePointCursors[li];
        // Advance monotonic cursor past already-passed point notes (O(1) amortized!)
        while (startIdx < points.length) {
          const pn = points[startIdx];
          if (pn.fake) {
            if (time <= pn.endTime) break;
          } else {
            const pst = noteStatuses[pn.id] ?? JudgeStatus.NotJudged;
            if (pst === JudgeStatus.NotJudged && time <= pn.time + 0.22) break;
          }
          startIdx++;
        }
        this.linePointCursors[li] = startIdx;

        for (let ni = startIdx; ni < points.length; ni++) {
          const note = points[ni];
          const st = noteStatuses[note.id] ?? JudgeStatus.NotJudged;
          if (!note.fake) {
            if (st !== JudgeStatus.NotJudged) continue;
            if (time > note.time + 0.22) continue;
          } else if (time > note.endTime) {
            continue;
          }
          if (note.time - time > note.visibleTime) continue;
          const hlOff = config.highlightMulti && note.highlight ? 1 : 0;
          const b =
            note.kind === NoteKind.Drag
              ? 4 + hlOff
              : note.kind === NoteKind.Flick
                ? 6 + hlOff
                : 2 + hlOff;
          this.noteBucketLines[b].push(li);
          this.noteBucketNotes[b].push(note);
        }
      }
    }

    // Draw Holds (buckets 0..1) then Point Notes (buckets 2..7) in contiguous single-texture batches
    for (let b = 0; b < 2; b++) {
      const bLines = this.noteBucketLines[b];
      const bNotes = this.noteBucketNotes[b];
      for (let k = 0; k < bNotes.length; k++) {
        const li = bLines[k];
        const note = bNotes[k];
        const pose = this.linePoses[li];
        const st = noteStatuses[note.id] ?? JudgeStatus.NotJudged;
        this.drawHoldNote(
          note,
          chart.lines[li],
          pose,
          pose.x * aspect,
          pose.y,
          aspect,
          this.lineHeights[li],
          time,
          noteHalfW,
          config,
          st,
          this.lineHasControls[li] === 1,
        );
      }
    }
    for (let b = 2; b < 8; b++) {
      const bLines = this.noteBucketLines[b];
      const bNotes = this.noteBucketNotes[b];
      for (let k = 0; k < bNotes.length; k++) {
        const li = bLines[k];
        const note = bNotes[k];
        const pose = this.linePoses[li];
        this.drawPointNote(
          note,
          chart.lines[li],
          pose,
          pose.x * aspect,
          pose.y,
          aspect,
          this.lineHeights[li],
          time,
          noteHalfW,
          config,
          this.lineHasControls[li] === 1,
        );
      }
    }

    // 6. Draw Bad note fade-out visuals (Phira/Phire dark crimson tint over 0.5s)
    if (this.badEffects.length > 0) {
      this.drawBadEffects(time, config);
    }

    // 7. Draw HitFX spritesheet animations
    if (config.hitFxEnabled && this.hitEffects.length > 0) {
      this.drawHitEffects(time, aspect, config);
    }

    this.batcher.end();

    // 8. Noise Area overlay (ported 3-state NoiseBlocks shader + touch glow)
    if (config.noiseEnabled && (chart.noiseAreas.length > 0 || noiseTouches.length > 0)) {
      this.noiseRenderer.render(
        chart.noiseAreas,
        time,
        config.noiseLowPerf,
        config.noiseNoDistortion,
        noiseTouches,
      );
    }

    // 8. PostFX pass (if active)
    if (hasPostFx && fboA && fboB) {
      this.postFx.applyEffects(chart.effects, time, fboA, fboB);
    }
  }

  private drawPointNote(
    note: Note,
    line: JudgeLine,
    pose: LineWorldPose,
    wx: number,
    wy: number,
    aspect: number,
    lineHeight: number,
    time: number,
    baseHalfW: number,
    config: PlayConfig,
    hasControls: boolean,
  ): void {
    const rawDist = (note.height - lineHeight) * note.speed + note.yOffset;
    if (line.cover && rawDist < -0.02 && time < note.time) return;

    let alpha = note.alpha;
    let ctrlY = 1;
    let ctrlPos = 1;
    let ctrlSize = 1;
    let ctrlSkew = 0;
    if (hasControls) {
      const absDist = Math.abs(rawDist);
      alpha *= evalControlCurve(line.alphaControl, absDist, 1);
      if (alpha <= 0.005) return;
      ctrlY = evalControlCurve(line.yControl, absDist, 1);
      ctrlPos = evalControlCurve(line.posControl, absDist, 1);
      ctrlSize = evalControlCurve(line.sizeControl, absDist, 1);
      ctrlSkew = evalControlCurve(line.skewControl, absDist, 0);
    } else if (alpha <= 0.005) {
      return;
    }

    const distY = rawDist * ctrlY * HEIGHT_UNIT_Y * note.above;
    // Cull far off-screen notes
    if (Math.abs(distY) > 4.2) return;

    const localX = note.x * aspect * ctrlPos + distY * ctrlSkew;

    const hl = config.highlightMulti && note.highlight;
    let glTex: GLTexture;
    let baseTex: GLTexture;
    if (note.kind === NoteKind.Drag) {
      baseTex = this.texDrag;
      glTex = hl ? this.texDragMH : this.texDrag;
    } else if (note.kind === NoteKind.Flick) {
      baseTex = this.texFlick;
      glTex = hl ? this.texFlickMH : this.texFlick;
    } else {
      baseTex = this.texClick;
      glTex = hl ? this.texClickMH : this.texClick;
    }

    // Compensate for MH outer glow padding in resource pack PNGs (matches Phire)
    const mhScale = hl ? glTex.width / Math.max(1, baseTex.width) : 1;
    const hw = baseHalfW * note.size * ctrlSize * mhScale;
    const hh = hw * (glTex.height / Math.max(1, glTex.width));

    // Fade slightly if past hit time (unjudged miss grace)
    const lateFade = time > note.time ? Math.max(0, 1 - (time - note.time) / 0.18) : 1;

    const tr = note.tint ? note.tint[0] : 1;
    const tg = note.tint ? note.tint[1] : 1;
    const tb = note.tint ? note.tint[2] : 1;
    this.batcher.drawTransformedRect(
      glTex.tex,
      wx,
      wy,
      pose.cos,
      pose.sin,
      localX - hw,
      distY - hh,
      localX + hw,
      distY + hh,
      0,
      0,
      1,
      1,
      tr,
      tg,
      tb,
      alpha * lateFade,
    );
  }

  /**
   * Phira-aligned Hold rendering using single-texture WebGL2 UV slicing (`holdAtlas: [tailTopPx, headBottomPx]`):
   * - ZERO seam gaps and ZERO semi-transparent double-blend overlap lines!
   * - Cleanly handles `top < bottom` decorative negative-length Holds (e.g. `甜甜饕餮糖糖.pez`).
   */
  private drawHoldNote(
    note: Note,
    line: JudgeLine,
    pose: LineWorldPose,
    wx: number,
    wy: number,
    aspect: number,
    lineHeight: number,
    time: number,
    baseHalfW: number,
    config: PlayConfig,
    status: number,
    hasControls: boolean,
  ): void {
    const started = time >= note.time;
    const rawBottom = started
      ? 0
      : (note.height - lineHeight) * (note.pgsHoldSpeed !== undefined ? 1 : note.speed) + note.yOffset;
    const rawTop =
      note.pgsHoldSpeed !== undefined
        ? (started
            ? Math.max(0, (note.endTime - time) * note.pgsHoldSpeed) + note.yOffset
            : rawBottom + (note.endTime - note.time) * note.pgsHoldSpeed)
        : (note.endHeight - lineHeight) * note.speed + note.yOffset;

    if (line.cover && rawTop < -0.02 && rawBottom < -0.02) return;

    let alpha = note.alpha * (status === JudgeStatus.Miss ? 0.45 : 1);
    let ctrlPos = 1;
    let ctrlSize = 1;
    let ctrlSkew = 0;
    let ctrlY = 1;
    if (hasControls) {
      const absDist = Math.abs(rawBottom);
      alpha *= evalControlCurve(line.alphaControl, absDist, 1);
      if (alpha <= 0.005) return;
      ctrlPos = evalControlCurve(line.posControl, absDist, 1);
      ctrlSize = evalControlCurve(line.sizeControl, absDist, 1);
      ctrlSkew = evalControlCurve(line.skewControl, absDist, 0);
      if (!started) ctrlY = evalControlCurve(line.yControl, absDist, 1);
    } else if (alpha <= 0.005) {
      return;
    }
    const bottomY = rawBottom * ctrlY * HEIGHT_UNIT_Y;
    const topY = rawTop * HEIGHT_UNIT_Y;
    const localX = note.x * aspect * ctrlPos + bottomY * note.above * ctrlSkew;

    const hl = config.highlightMulti && note.highlight;
    const glTex = hl ? this.texHoldMH : this.texHold;
    const atlas = hl ? this.pack.info.holdAtlasMH : this.pack.info.holdAtlas;

    const texW = Math.max(1, glTex.width);
    const texH = Math.max(1, glTex.height);
    const tailPx = Math.max(0, Math.min(texH * 0.45, atlas[0]));
    const headPx = Math.max(0, Math.min(texH * 0.45, atlas[1]));

    const vTail = tailPx / texH;
    const vHead = 1 - headPx / texH;

    // Compensate for Hold MH outer glow padding so inner Hold bar width matches normal Hold
    const mhScale = hl ? texW / Math.max(1, this.texHold.width) : 1;
    const hw = baseHalfW * note.size * ctrlSize * mhScale;
    const worldPerPx = (hw * 2) / texW;
    const headH = headPx * worldPerPx;
    const tailH = tailPx * worldPerPx;
    const dir = note.above; // +1 above, -1 below

    const tr = note.tint ? note.tint[0] : 1;
    const tg = note.tint ? note.tint[1] : 1;
    const tb = note.tint ? note.tint[2] : 1;
    const drawSlice = (yA: number, yB: number, vTop: number, vBot: number) => {
      const ly0 = dir === 1 ? yA : -yB;
      const ly1 = dir === 1 ? yB : -yA;
      const uv0 = dir === 1 ? vTop : vBot;
      const uv1 = dir === 1 ? vBot : vTop;
      this.batcher.drawTransformedRect(
        glTex.tex,
        wx,
        wy,
        pose.cos,
        pose.sin,
        localX - hw,
        ly0,
        localX + hw,
        ly1,
        0,
        uv0,
        1,
        uv1,
        tr,
        tg,
        tb,
        alpha,
      );
    };

    if (topY < bottomY) {
      // Negative-length decorative Hold (e.g. `under0speedhold` / `HoldHead`):
      // Skip body; draw upright head (before hit time) and upright tail cap.
      if (!started && headH > 0) {
        drawSlice(bottomY - headH * 0.5, bottomY + headH * 0.5, vHead, 1);
      }
      if (tailH > 0) {
        drawSlice(topY, topY + tailH, 0, vTail);
      }
      return;
    }

    // Normal Hold: exact edge-to-edge UV slicing with zero overlap!
    const bodyStart = this.pack.info.holdCompact
      ? bottomY
      : !started || this.pack.info.holdKeepHead
        ? bottomY + headH * 0.5
        : bottomY;
    const bodyEnd = this.pack.info.holdCompact ? topY : Math.max(bodyStart, topY);

    // 1. Body
    if (bodyEnd > bodyStart + 1e-4) {
      drawSlice(bodyStart, bodyEnd, vTail, vHead);
    }

    // 2. Head cap (hidden once note.time is reached unless holdKeepHead)
    if ((!started || this.pack.info.holdKeepHead) && headH > 0) {
      const hBot = this.pack.info.holdCompact ? bottomY - headH : bottomY - headH * 0.5;
      const hTop = this.pack.info.holdCompact ? bottomY : bottomY + headH * 0.5;
      drawSlice(hBot, hTop, vHead, 1);
    }

    // 3. Tail cap
    if (tailH > 0) {
      drawSlice(bodyEnd, bodyEnd + tailH, 0, vTail);
    }
  }

  private drawBadEffects(time: number, config: PlayConfig): void {
    const dur = 0.5;
    const baseHalfW = 0.225 * config.noteScale;
    let writeIdx = 0;
    for (let i = 0; i < this.badEffects.length; i++) {
      const b = this.badEffects[i];
      const elapsed = time - b.startTime;
      if (elapsed < 0 || elapsed >= dur) continue;
      this.badEffects[writeIdx++] = b;
      const alpha = Math.max(0, 1 - elapsed / dur);
      const glTex = this.texClick;
      const hw = baseHalfW * b.size;
      const hh = hw * (glTex.height / Math.max(1, glTex.width));
      this.batcher.drawTransformedRect(
        glTex.tex,
        b.x,
        b.y,
        Math.cos(b.rot),
        Math.sin(b.rot),
        -hw,
        -hh,
        hw,
        hh,
        0,
        0,
        1,
        1,
        0.4235,
        0.2627,
        0.2627,
        alpha,
      );
    }
    this.badEffects.length = writeIdx;
  }

  private drawHitEffects(time: number, aspect: number, config: PlayConfig): void {
    void aspect;
    const info = this.pack.info;
    const dur = Math.max(0.05, info.hitFxDuration);
    const [cols, rows] = info.hitFx;
    const totalFrames = Math.max(1, cols * rows);
    // Main HitFX slightly wider than Hold/Note width (noteHalfW = 0.225 -> baseSize = ~0.329)
    const noteHalfW = 0.225 * config.noteScale;
    const baseSize = noteHalfW * 1.46 * info.hitFxScale * config.particleSize;

    // Pass 1: Compact expired entries and batch ALL texHitFx sprites into 1 draw call
    let writeIdx = 0;
    for (let i = 0; i < this.hitEffects.length; i++) {
      const fx = this.hitEffects[i];
      const elapsed = time - fx.startTime;
      if (elapsed < 0 || elapsed >= dur) continue;
      this.hitEffects[writeIdx++] = fx;

      const t = elapsed / dur;
      const frame = Math.min(totalFrames - 1, Math.floor(t * totalFrames));
      const col = frame % cols;
      const row = Math.floor(frame / cols);
      const u0 = col / cols;
      const v0 = row / rows;
      const u1 = (col + 1) / cols;
      const v1 = (row + 1) / rows;

      // Phira/Phire ColorCurve: start=1.0, mid=0.7 (at t=0.5), end=0.0
      const curveAlpha = t < 0.5 ? 1.0 - 0.6 * t : 0.7 * (1.0 - (t - 0.5) * 2.0);
      const cos = Math.cos(fx.rot);
      const sin = Math.sin(fx.rot);
      const r = info.hitFxTinted ? fx.color[0] : 1;
      const g = info.hitFxTinted ? fx.color[1] : 1;
      const b = info.hitFxTinted ? fx.color[2] : 1;
      const a = Math.max(0, Math.min(1, fx.color[3] * curveAlpha));

      this.batcher.drawTransformedRect(
        this.texHitFx.tex,
        fx.x,
        fx.y,
        cos,
        sin,
        -baseSize,
        -baseSize,
        baseSize,
        baseSize,
        u0,
        v0,
        u1,
        v1,
        r,
        g,
        b,
        a,
      );
    }
    this.hitEffects.length = writeIdx;

    // Pass 2: Batch ALL 4-square scatter particles into 1 single whiteTex draw call (zero texture thrashing!)
    if (!info.hideParticles && writeIdx > 0) {
      const baseParticleHalf = baseSize * (5 / 44);
      const distFactor = (2.25 / 6.0) * config.particleRadius * config.noteScale;
      for (let i = 0; i < writeIdx; i++) {
        const fx = this.hitEffects[i];
        const elapsed = time - fx.startTime;
        const t = elapsed / dur;
        const curveAlpha = t < 0.5 ? 1.0 - 0.6 * t : 0.7 * (1.0 - (t - 0.5) * 2.0);
        const r = info.hitFxTinted ? fx.color[0] : 1;
        const g = info.hitFxTinted ? fx.color[1] : 1;
        const b = info.hitFxTinted ? fx.color[2] : 1;
        const pAlpha = Math.max(0, Math.min(1, fx.color[3] * curveAlpha));
        const decel = 1.0 - Math.exp(-6.0 * elapsed);
        for (let k = 0; k < 4; k++) {
          const h1 = Math.sin((fx.seed * 13.7 + k * 7.3) * 127.1 + 311.7) * 43758.5453123;
          const h2 = Math.sin((fx.seed * 29.1 + k * 11.9) * 269.5 + 183.3) * 43758.5453123;
          const h3 = Math.sin((fx.seed * 47.3 + k * 17.1) * 419.2 + 371.9) * 43758.5453123;
          const rAng = h1 - Math.floor(h1);
          const rVel = h2 - Math.floor(h2);
          const rSize = h3 - Math.floor(h3);

          const ang = rAng * Math.PI * 2;
          const velMul = 1.0 - rVel * 0.1;
          const sizeMul = 1.0 - rSize * 0.3;
          const dist = distFactor * velMul * decel;
          const pSize = baseParticleHalf * sizeMul;
          const px = fx.x + Math.cos(ang) * dist;
          const py = fx.y + Math.sin(ang) * dist;
          this.batcher.drawTransformedRect(
            this.batcher.whiteTex.tex,
            px,
            py,
            1,
            0,
            -pSize,
            -pSize,
            pSize,
            pSize,
            0,
            0,
            1,
            1,
            r,
            g,
            b,
            pAlpha,
          );
        }
      }
    }
  }

  public destroy(): void {
    this.clearChartAssets();
    this.deletePackTextures();
    this.batcher.deleteTexture(this.bgTex);
    this.postFx.destroy();
    this.noiseRenderer.destroy();
    this.batcher.destroy();
  }
}
