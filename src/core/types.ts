/**
 * Canonical clean-room data model for phiplay-core.
 *
 * Coordinate convention (Phira / RPE normalized space):
 * - Stage space: x in [-1, 1] (left to right), y in [-1, 1] (bottom to top)
 *   Wait: to keep transforms intuitive and match Phira/RPE directly:
 *   - RPE native space is 1350 x 900 centered at (0, 0), +x right, +y up.
 *   - We normalize judge line positions to RPE stage half-units:
 *     x in [-1, 1] maps to [-675, +675] (width = 1350)
 *     y in [-1, 1] maps to [-450, +450] (height = 900)
 *   - Note speed height unit: 1.0 height unit = 120 RPE pixels = (120 / 450) = 4/15 of half-height
 *     (which is 2/15 of full stage height, matching Phira's `HEIGHT_RATIO = 0.831` / RPE 120px/s at speed=1).
 *   - Rotation: radians, counter-clockwise positive in +y-up space (so RPE clockwise degrees => `-deg * Math.PI / 180`).
 *   - All timestamps and heights are strictly IEEE-754 float64 (seconds).
 */

export type RGB = readonly [number, number, number];
export type RGBA = readonly [number, number, number, number];

export type ChartFormat = 'rpe' | 'pgs' | 'pec';

export const NoteKind = {
  Tap: 1,
  Hold: 2,
  Flick: 3,
  Drag: 4,
} as const;
export type NoteKind = (typeof NoteKind)[keyof typeof NoteKind];

export const JudgeStatus = {
  NotJudged: 0,
  Perfect: 1,
  Good: 2,
  Bad: 3,
  Miss: 4,
  Holding: 5,
} as const;
export type JudgeStatus = (typeof JudgeStatus)[keyof typeof JudgeStatus];

export type FlipMode = 'none' | 'x' | 'y' | 'xy';

export type AttachUITarget =
  | 'pause'
  | 'combonumber'
  | 'combo'
  | 'score'
  | 'bar'
  | 'name'
  | 'level';

export interface CustomEasingNode {
  x: number;
  y: number;
  mode?: string;
}

export interface EasingSpec {
  /** 1..29 RPE easing ID (1 = linear). 0 also treated as linear. */
  type: number;
  /** Window start in [0, 1], default 0. */
  left?: number;
  /** Window end in [0, 1], default 1. */
  right?: number;
  /** Optional cubic bezier [x1, y1, x2, y2]. When present, overrides `type`. */
  bezier?: readonly [number, number, number, number];
  /** Optional RPE-Next customEasing.curve.nodes (e.g. BadApple_rpen_blockarea.zip). */
  curveNodes?: readonly CustomEasingNode[];
  /** Optional RPE-Next customEasing.domain (`[start, end]` mapped from `[0, 1]`). */
  curveDomain?: readonly [number, number];
}

export interface Keyframe<T> {
  /** Start time in seconds (float64). */
  startTime: number;
  /** End time in seconds (float64). */
  endTime: number;
  start: T;
  end: T;
  easing: EasingSpec;
}

export interface ControlPoint {
  /** Distance from judge line in height units (or RPE pixels normalized to stage height). */
  x: number;
  value: number;
  easing: EasingSpec;
}

export interface SpeedEvent {
  startTime: number;
  endTime: number;
  start: number;
  end: number;
  /** Easing for speed transition (linear by default; PGS/PEC constant start=end). */
  easing?: EasingSpec;
}

export interface Note {
  id: number;
  lineIndex: number;
  kind: NoteKind;
  /** Exact hit time in seconds (float64). */
  time: number;
  /** Hold end time in seconds (= time for non-Hold notes). */
  endTime: number;
  /** Horizontal offset on the judge line in normalized [-1, 1] stage-half-width units. */
  x: number;
  /** Vertical spawn offset in height units (RPE `yOffset` / 120). */
  yOffset: number;
  /** Speed multiplier for this note. */
  speed: number;
  /** 1 = above line (+y in line local space), -1 = below line (-y). */
  above: 1 | -1;
  /** Whether this note is decorative (not judged). */
  fake: boolean;
  /** Highlighted simultaneously with another note (multi-hit). */
  highlight: boolean;
  /** Width scale multiplier (RPE `size`, default 1). */
  size: number;
  /** Alpha in [0, 1] (RPE `alpha / 255`, default 1). */
  alpha: number;
  /** Visibility lead time in seconds (note hidden while `note.time - t > visibleTime`). */
  visibleTime: number;
  /** Optional custom hitsound key (from archive). */
  hitsound?: string;
  /** Optional RPE note tint color [r, g, b] in [0, 1]. */
  tint?: RGB;
  /** Optional RPE hit effect tint color [r, g, b] in [0, 1]. */
  tintHitEffects?: RGB;
  /** Precomputed height integral at `time` (float64). */
  height: number;
  /** Precomputed height integral at `endTime` (float64). */
  endHeight: number;
  /** Optional PGS Hold constant scroll speed in height units/sec (Hold body uses (endTime - t) * pgsHoldSpeed). */
  pgsHoldSpeed?: number;
}

export type LineKind =
  | { type: 'normal' }
  | { type: 'texture'; imageName: string }
  | { type: 'gif'; imageName: string }
  | { type: 'paint' }
  | { type: 'text' };

export interface AnimTrackData<T> {
  keyframes: Keyframe<T>[];
  defaultValue: T;
}

export interface JudgeLine {
  index: number;
  name: string;
  /** Parent line index (-1 if root). Evaluated hierarchically at render time — no baking! */
  parentIndex: number;
  /** Whether child inherits parent rotation (RPE `rotateWithFather`). */
  rotateWithParent: boolean;
  /** Draw order (smaller first; ties broken by `index`). */
  zOrder: number;
  /** Anchor [ax, ay] in [0, 1] for texture/text lines (default [0.5, 0.5]). */
  anchor: readonly [number, number];
  /** Line visual kind. */
  kind: LineKind;
  /** Optional UI element attached to this line. */
  attachUI?: AttachUITarget;
  /** Clip notes behind the judge line (RPE `isCover === 1`). */
  cover: boolean;
  /** Whether texture scales to cover viewport (RPE `isGif` / `bpmfactor`). */
  textureScaleWithAspect?: boolean;
  /** Multi-layer additive animation tracks for core transform. */
  moveX: AnimTrackData<number>[];
  moveY: AnimTrackData<number>[];
  /** Rotation in radians (CCW positive). */
  rotate: AnimTrackData<number>[];
  /** Alpha in [0, 1]. */
  alpha: AnimTrackData<number>[];
  /** Speed timeline segments (summed across all layers). */
  speedEvents: SpeedEvent[];
  /** Extended RPE tracks. */
  scaleX: AnimTrackData<number>;
  scaleY: AnimTrackData<number>;
  color: AnimTrackData<RGB>;
  incline: AnimTrackData<number>;
  text: AnimTrackData<string>;
  paint: AnimTrackData<number>;
  gifProgress: AnimTrackData<number>;
  /** RPE note distance control curves. */
  alphaControl?: ControlPoint[];
  posControl?: ControlPoint[];
  sizeControl?: ControlPoint[];
  skewControl?: ControlPoint[];
  yControl?: ControlPoint[];
  /** All notes on this line, sorted by `time` ascending. */
  notes: Note[];
  /** Precomputed exact float64 speed timeline (populated by parser/compiler). */
  speedTimeline?: import('./speed.ts').SpeedTimeline;
}

export interface BpmSegment {
  /** Beat number where this BPM starts. */
  startBeat: number;
  /** Exact start time in seconds (float64). */
  startTime: number;
  /** Beats per minute (> 0). */
  bpm: number;
}

export interface ExtraEffectUniform {
  name: string;
  kind: 'float' | 'vec2' | 'vec4' | 'color';
  track: AnimTrackData<number | number[]>;
}

export interface ExtraEffect {
  startTime: number;
  endTime: number;
  shader: string;
  global: boolean;
  order?: number;
  uniforms: ExtraEffectUniform[];
}

export interface ExtraVideo {
  path: string;
  startTime: number;
  scale: 'cropCenter' | 'inside' | 'fit';
  alpha: AnimTrackData<number>;
  dim: AnimTrackData<number>;
  zIndex?: number;
}

export interface NoisePoint {
  x: number;
  y: number;
}

export interface NoiseInterval {
  start: number;
  end: number;
  readyFlash: number;
}

export interface NoiseRotateEvent {
  anchor: NoisePoint;
  time: number;
  rotation: number;
  easeType: number;
  easing?: EasingSpec;
}

export interface NoiseMoveEvent {
  endPosition: NoisePoint;
  time: number;
  easeTypeX: number;
  easeTypeY: number;
  easingX?: EasingSpec;
  easingY?: EasingSpec;
}

export interface NoiseScaleEvent {
  anchor: NoisePoint;
  time: number;
  scale: NoisePoint;
  easeTypeX: number;
  easeTypeY: number;
  easingX?: EasingSpec;
  easingY?: EasingSpec;
}

export interface NoiseArea {
  id: number;
  isRpe: boolean;
  bottomLeft: NoisePoint;
  topRight: NoisePoint;
  appearTime: number;
  enableTime: number;
  disableTime: number;
  disappearTime: number;
  isSubtract: boolean;
  layer: number;
  intervals: NoiseInterval[];
  rotateEvents: NoiseRotateEvent[];
  moveEvents: NoiseMoveEvent[];
  scaleEvents: NoiseScaleEvent[];
  /** Independent RPE-Next tracks (exact customEasing.curve & 1350x900 coordinates, no splitting!). */
  rpeMoveX?: AnimTrackData<number>;
  rpeMoveY?: AnimTrackData<number>;
  rpeScaleX?: AnimTrackData<number>;
  rpeScaleY?: AnimTrackData<number>;
  rpeRotate?: AnimTrackData<number>;
}

export interface ChartMeta {
  name: string;
  composer: string;
  charter: string;
  illustrator: string;
  level: string;
  /** Chart audio offset in seconds (RPE `META.offset / 1000` or PGS `offset`). */
  offset: number;
  /** Optional aspect ratio override from chart/extra. */
  aspectRatio?: number;
  /** Optional audio filename from RPE META.song */
  song?: string;
  /** Optional background filename from RPE META.background */
  background?: string;
}

export interface Chart {
  format: ChartFormat;
  meta: ChartMeta;
  bpmSegments: BpmSegment[];
  lines: JudgeLine[];
  /** Total non-fake notes. */
  noteCount: number;
  /** Estimated chart duration in seconds (max note/event time). */
  duration: number;
  /** Optional Phira extra.json features. */
  effects: ExtraEffect[];
  videos: ExtraVideo[];
  noiseAreas: NoiseArea[];
}

export interface PlayConfig {
  noteScale: number;
  backgroundDim: number;
  backgroundVisible: boolean;
  backgroundBlur: boolean;
  /** User audio offset in ms (positive = audio delayed / notes earlier). */
  chartOffsetMs: number;
  musicVolume: number;
  soundVolume: number;
  autoplay: boolean;
  keyboardPlay: boolean;
  highlightMulti: boolean;
  lineColorFeedback: boolean;
  hitFxEnabled: boolean;
  showTransition: boolean;
  audioStable: boolean;
  renderScale: number;
  flip: FlipMode;
  particleSize: number;
  particleRadius: number;
  noiseEnabled: boolean;
  noiseMechanic: boolean;
  noisePrecise: boolean;
  noiseNoDistortion: boolean;
  noiseLowPerf: boolean;
  shaderEnabled: boolean;
}

export function createDefaultPlayConfig(): PlayConfig {
  return {
    noteScale: 1.0,
    backgroundDim: 0.6,
    backgroundVisible: true,
    backgroundBlur: true,
    chartOffsetMs: 0,
    musicVolume: 1.0,
    soundVolume: 1.0,
    autoplay: false,
    keyboardPlay: false,
    highlightMulti: true,
    lineColorFeedback: true,
    hitFxEnabled: true,
    showTransition: true,
    audioStable: true,
    renderScale: 1.0,
    flip: 'none',
    particleSize: 1.0,
    particleRadius: 1.0,
    noiseEnabled: true,
    noiseMechanic: true,
    noisePrecise: false,
    noiseNoDistortion: false,
    noiseLowPerf: false,
    shaderEnabled: true,
  };
}

export type PlayerState =
  | 'uncreated'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'destroyed';

export interface PlayResult {
  score: number;
  accuracy: number;
  maxCombo: number;
  perfect: number;
  good: number;
  bad: number;
  miss: number;
  early: number;
  late: number;
  totalNotes: number;
  fullCombo: boolean;
  allPerfect: boolean;
  grade: 'phi' | 'V' | 'S' | 'A' | 'B' | 'C' | 'F';
  avgOffsetMs: number;
  stdDevMs: number;
}

export interface PracticeState {
  active: boolean;
  startTime: number;
  endTime: number;
  speed: number;
}

export interface LoadLogEvent {
  stage: string;
  detail?: string;
}

export interface LoadedArchive {
  chart: Chart;
  audioBytes?: ArrayBuffer;
  audioName?: string;
  backgroundBlob?: Blob;
  backgroundName?: string;
  /** Extra textures / GIFs keyed by normalized filename. */
  images: Map<string, Blob>;
  /** Custom hitsound audio bytes keyed by normalized filename. */
  hitsounds: Map<string, ArrayBuffer>;
  /** Custom GLSL fragment shaders keyed by filename. */
  shaders: Map<string, string>;
  /** Extra video blobs keyed by filename. */
  videos: Map<string, Blob>;
  /** Custom font blob if bundled. */
  fontBlob?: Blob;
}
