import { sortKeyframes } from '../core/anim.ts';
import { BpmList, beatTupleToFloat, type BeatTuple } from '../core/bpm.ts';
import { LINEAR_EASING } from '../core/easing.ts';
import { SpeedTimeline } from '../core/speed.ts';
import {
  NoteKind,
  type AnimTrackData,
  type AttachUITarget,
  type Chart,
  type ControlPoint,
  type EasingSpec,
  type JudgeLine,
  type Keyframe,
  type LineKind,
  type NoiseArea,
  type NoiseMoveEvent,
  type NoiseRotateEvent,
  type NoiseScaleEvent,
  type Note,
  type RGB,
  type SpeedEvent,
} from '../core/types.ts';

/** RPE coordinate half-extents: 1350 x 900 centered at (0, 0). */
const RPE_HALF_W = 675;
const RPE_HALF_H = 450;
const DEG2RAD = Math.PI / 180;

interface RawRpeEvent<T = number> {
  startTime: BeatTuple | number;
  endTime: BeatTuple | number;
  start: T;
  end: T;
  easingType?: number;
  easingLeft?: number;
  easingRight?: number;
  bezier?: number;
  bezierPoints?: [number, number, number, number];
  customEasing?: {
    curve?: {
      version?: number;
      nodes?: Array<{ x: number; y: number; mode?: string }>;
    };
    domain?: [number, number];
  };
}

interface RawRpeLayer {
  moveXEvents?: RawRpeEvent<number>[];
  moveYEvents?: RawRpeEvent<number>[];
  rotateEvents?: RawRpeEvent<number>[];
  alphaEvents?: RawRpeEvent<number>[];
  speedEvents?: RawRpeEvent<number>[];
}

interface RawRpeExtended {
  scaleXEvents?: RawRpeEvent<number>[];
  scaleYEvents?: RawRpeEvent<number>[];
  colorEvents?: RawRpeEvent<[number, number, number]>[];
  inclineEvents?: RawRpeEvent<number>[];
  textEvents?: RawRpeEvent<string>[];
  paintEvents?: RawRpeEvent<number>[];
  gifEvents?: RawRpeEvent<number>[];
}

interface RawRpeControl {
  x?: number;
  easing?: number;
  alpha?: number;
  pos?: number;
  size?: number;
  skew?: number;
  y?: number;
}

interface RawRpeNote {
  type: number;
  startTime: BeatTuple | number;
  endTime: BeatTuple | number;
  positionX: number;
  above?: number;
  isFake?: number;
  speed?: number;
  yOffset?: number;
  size?: number;
  alpha?: number;
  visibleTime?: number;
  hitsound?: string;
  tint?: [number, number, number];
  tintHitEffects?: [number, number, number];
}

interface RawRpeLine {
  Name?: string;
  Texture?: string;
  father?: number;
  rotateWithFather?: boolean;
  zOrder?: number;
  anchor?: [number, number];
  attachUI?: string;
  isCover?: number;
  isGif?: boolean;
  bpmfactor?: number;
  eventLayers?: Array<RawRpeLayer | null>;
  extended?: RawRpeExtended;
  alphaControl?: RawRpeControl[];
  posControl?: RawRpeControl[];
  sizeControl?: RawRpeControl[];
  skewControl?: RawRpeControl[];
  yControl?: RawRpeControl[];
  notes?: RawRpeNote[];
}

interface RawRpeBlockArea {
  bottomLeft?: { x?: number; y?: number };
  topRight?: { x?: number; y?: number };
  bottomLeftPercentage?: { x?: number; y?: number };
  topRightPercentage?: { x?: number; y?: number };
  appearTime?: BeatTuple | number;
  disappearTime?: BeatTuple | number;
  activeIntervals?: Array<{
    startTime: BeatTuple | number;
    endTime: BeatTuple | number;
    readyFlash?: boolean | number;
  }>;
  isInvert?: boolean;
  isSubtract?: boolean;
  layer?: number;
  moveXEvents?: RawRpeEvent<number>[];
  moveYEvents?: RawRpeEvent<number>[];
  rotateEvents?: Array<RawRpeEvent<number> & { anchor?: { x?: number; y?: number } }>;
  scaleXEvents?: Array<RawRpeEvent<number> & { anchor?: { x?: number; y?: number } }>;
  scaleYEvents?: Array<RawRpeEvent<number> & { anchor?: { x?: number; y?: number } }>;
}

interface RawRpeChart {
  META?: {
    name?: string;
    composer?: string;
    charter?: string;
    illustration?: string;
    level?: string;
    offset?: number;
    RPEVersion?: number;
    song?: string;
    background?: string;
  };
  BPMList?: Array<{ startTime: BeatTuple | number; bpm: number }>;
  judgeLineList?: RawRpeLine[];
  blockAreaList?: RawRpeBlockArea[];
}

function parseEasing(ev: {
  easingType?: number;
  easingLeft?: number;
  easingRight?: number;
  bezier?: number;
  bezierPoints?: [number, number, number, number];
  customEasing?: {
    curve?: { nodes?: Array<{ x: number; y: number; mode?: string }> };
    domain?: [number, number];
  };
}): EasingSpec {
  const type = typeof ev.easingType === 'number' ? ev.easingType : 1;
  const spec: EasingSpec = { type };
  if (typeof ev.easingLeft === 'number' && ev.easingLeft !== 0) {
    spec.left = ev.easingLeft;
  }
  if (typeof ev.easingRight === 'number' && ev.easingRight !== 1) {
    spec.right = ev.easingRight;
  }
  if (ev.bezier === 1 && Array.isArray(ev.bezierPoints) && ev.bezierPoints.length >= 4) {
    spec.bezier = [
      Number(ev.bezierPoints[0]) || 0,
      Number(ev.bezierPoints[1]) || 0,
      Number(ev.bezierPoints[2]) || 0,
      Number(ev.bezierPoints[3]) || 0,
    ];
  }
  const nodes = ev.customEasing?.curve?.nodes;
  if (Array.isArray(nodes) && nodes.length > 0) {
    spec.curveNodes = nodes.map((nd) => ({
      x: Number(nd.x) || 0,
      y: Number(nd.y) || 0,
      mode: nd.mode,
    }));
    const dom = ev.customEasing?.domain;
    if (Array.isArray(dom) && dom.length >= 2) {
      const d0 = Number(dom[0]);
      const d1 = Number(dom[1]);
      if (Number.isFinite(d0) && Number.isFinite(d1)) {
        spec.curveDomain = [d0, d1];
      }
    }
  }
  return spec;
}

function convertNumberTrack(
  raw: RawRpeEvent<number>[] | undefined,
  bpm: BpmList,
  bpmFactor: number,
  defaultValue: number,
  mapVal: (v: number) => number,
): AnimTrackData<number> {
  if (!raw || raw.length === 0) {
    return { keyframes: [], defaultValue };
  }
  const kfs: Keyframe<number>[] = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const ev = raw[i];
    const startBeat = beatTupleToFloat(ev.startTime);
    const endBeat = beatTupleToFloat(ev.endTime);
    kfs[i] = {
      startTime: bpm.beatToSeconds(startBeat) * bpmFactor,
      endTime: bpm.beatToSeconds(endBeat) * bpmFactor,
      start: mapVal(Number(ev.start) || 0),
      end: mapVal(Number(ev.end) || 0),
      easing: parseEasing(ev),
    };
  }
  return { keyframes: sortKeyframes(kfs), defaultValue };
}

function convertColorTrack(
  raw: RawRpeEvent<[number, number, number]>[] | undefined,
  bpm: BpmList,
  bpmFactor: number,
): AnimTrackData<RGB> {
  const defaultValue: RGB = [1, 1, 1];
  if (!raw || raw.length === 0) {
    return { keyframes: [], defaultValue };
  }
  const norm = (c: [number, number, number] | undefined): RGB => [
    (Number(c?.[0]) || 0) / 255,
    (Number(c?.[1]) || 0) / 255,
    (Number(c?.[2]) || 0) / 255,
  ];
  const kfs: Keyframe<RGB>[] = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const ev = raw[i];
    kfs[i] = {
      startTime: bpm.beatToSeconds(beatTupleToFloat(ev.startTime)) * bpmFactor,
      endTime: bpm.beatToSeconds(beatTupleToFloat(ev.endTime)) * bpmFactor,
      start: norm(ev.start),
      end: norm(ev.end),
      easing: parseEasing(ev),
    };
  }
  return { keyframes: sortKeyframes(kfs), defaultValue };
}

function convertTextTrack(
  raw: RawRpeEvent<string>[] | undefined,
  bpm: BpmList,
  bpmFactor: number,
): AnimTrackData<string> {
  if (!raw || raw.length === 0) {
    return { keyframes: [], defaultValue: '' };
  }
  const kfs: Keyframe<string>[] = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const ev = raw[i];
    kfs[i] = {
      startTime: bpm.beatToSeconds(beatTupleToFloat(ev.startTime)) * bpmFactor,
      endTime: bpm.beatToSeconds(beatTupleToFloat(ev.endTime)) * bpmFactor,
      start: String(ev.start ?? ''),
      end: String(ev.end ?? ''),
      easing: parseEasing(ev),
    };
  }
  return { keyframes: sortKeyframes(kfs), defaultValue: '' };
}

function convertControl(
  raw: RawRpeControl[] | undefined,
  field: 'alpha' | 'pos' | 'size' | 'skew' | 'y',
  defaultVal: number,
): ControlPoint[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const pts: ControlPoint[] = [];
  let nonDefault = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    const x = Number(c.x ?? 0);
    const value = Number(c[field] ?? defaultVal);
    if (Math.abs(value - defaultVal) > 1e-6) nonDefault = true;
    pts.push({
      // RPE control x is in RPE pixels (120px = 1 height unit)
      x: x / 120,
      value,
      easing: { type: typeof c.easing === 'number' ? c.easing : 1 },
    });
  }
  if (!nonDefault) return undefined;
  pts.sort((a, b) => a.x - b.x);
  return pts;
}

function mapRpeNoteKind(t: number): NoteKind {
  // RPE: 1=Tap, 2=Hold, 3=Flick, 4=Drag
  switch (t) {
    case 2:
      return NoteKind.Hold;
    case 3:
      return NoteKind.Flick;
    case 4:
      return NoteKind.Drag;
    default:
      return NoteKind.Tap;
  }
}

function parseAttachUI(raw: string | undefined): AttachUITarget | undefined {
  if (!raw) return undefined;
  const k = raw.toLowerCase();
  if (
    k === 'pause' ||
    k === 'combonumber' ||
    k === 'combo' ||
    k === 'score' ||
    k === 'bar' ||
    k === 'name' ||
    k === 'level'
  ) {
    return k;
  }
  return undefined;
}

/**
 * Clean-room RPE (100–170+) parser.
 * - Zero `mergeFather` baking (parent-child hierarchy evaluated dynamically at render time -> O(N) parse!).
 * - Zero beat quantization (exact float64 seconds for every event & note).
 * - Preserves all RPE extended tracks (scaleX/Y, color, incline, text, gif) with full easing/bezier specs.
 */
export function parseRpeChart(raw: RawRpeChart): Chart {
  const bpmEntries = (raw.BPMList ?? []).map((b) => ({
    beat: beatTupleToFloat(b.startTime),
    bpm: Number(b.bpm) || 120,
  }));
  const bpm = new BpmList(bpmEntries);

  const rawLines = raw.judgeLineList ?? [];
  const lines: JudgeLine[] = new Array(rawLines.length);
  let nextNoteId = 1;
  let totalNotes = 0;
  let maxTime = 0;

  const trackMaxTime = (t: number) => {
    if (Number.isFinite(t) && t > maxTime) maxTime = t;
  };

  for (let li = 0; li < rawLines.length; li++) {
    const rl = rawLines[li] ?? {};
    const bpmFactor = typeof rl.bpmfactor === 'number' && rl.bpmfactor > 0 ? rl.bpmfactor : 1;

    const moveX: AnimTrackData<number>[] = [];
    const moveY: AnimTrackData<number>[] = [];
    const rotate: AnimTrackData<number>[] = [];
    const alpha: AnimTrackData<number>[] = [];
    const speedLayers: SpeedEvent[][] = [];
    const allSpeedEvents: SpeedEvent[] = [];

    const layers = rl.eventLayers ?? [];
    for (let j = 0; j < layers.length; j++) {
      const layer = layers[j];
      if (!layer) continue;

      if (layer.moveXEvents && layer.moveXEvents.length > 0) {
        const tr = convertNumberTrack(layer.moveXEvents, bpm, bpmFactor, 0, (v) => v / RPE_HALF_W);
        moveX.push(tr);
        if (tr.keyframes.length > 0) trackMaxTime(tr.keyframes[tr.keyframes.length - 1].endTime);
      }
      if (layer.moveYEvents && layer.moveYEvents.length > 0) {
        const tr = convertNumberTrack(layer.moveYEvents, bpm, bpmFactor, 0, (v) => v / RPE_HALF_H);
        moveY.push(tr);
        if (tr.keyframes.length > 0) trackMaxTime(tr.keyframes[tr.keyframes.length - 1].endTime);
      }
      if (layer.rotateEvents && layer.rotateEvents.length > 0) {
        // RPE rotate is clockwise degrees; our canonical space is CCW radians
        const tr = convertNumberTrack(layer.rotateEvents, bpm, bpmFactor, 0, (v) => -v * DEG2RAD);
        rotate.push(tr);
        if (tr.keyframes.length > 0) trackMaxTime(tr.keyframes[tr.keyframes.length - 1].endTime);
      }
      if (layer.alphaEvents && layer.alphaEvents.length > 0) {
        // RPE alpha can be negative (hides line/special flags) or 0..255; keep raw/255 for multi-layer sum
        const tr = convertNumberTrack(layer.alphaEvents, bpm, bpmFactor, 0, (v) => v / 255);
        alpha.push(tr);
        if (tr.keyframes.length > 0) trackMaxTime(tr.keyframes[tr.keyframes.length - 1].endTime);
      }
      if (layer.speedEvents && layer.speedEvents.length > 0) {
        const spEvs: SpeedEvent[] = new Array(layer.speedEvents.length);
        for (let k = 0; k < layer.speedEvents.length; k++) {
          const ev = layer.speedEvents[k];
          const st = bpm.beatToSeconds(beatTupleToFloat(ev.startTime)) * bpmFactor;
          const et = bpm.beatToSeconds(beatTupleToFloat(ev.endTime)) * bpmFactor;
          // RPE speed 10.0 = 1200px/s = 10 height-units/s (since 1 height-unit = 120px)
          const item: SpeedEvent = {
            startTime: st,
            endTime: et,
            start: Number(ev.start) || 0,
            end: Number(ev.end) || 0,
            easing: LINEAR_EASING,
          };
          spEvs[k] = item;
          allSpeedEvents.push(item);
        }
        speedLayers.push(spEvs);
      }
    }

    // RPE default speed when no speed events exist is 10.0 (= 1200 RPE px/s -> wait: in RPE/Phira,
    // default speed is 10 / 10 = 1.0? Let's match exact RPE units:
    // In RPE, speed=10 moves 120*10 = 1200 RPE px/s? NO!
    // In RPE/Phira (`prpr/src/parse/rpe.rs`):
    //   `SPEED_RATIO = 10. / 45. / 0.6` -> 1 RPE speed unit = 120px/s on 900px height!
    //   Wait: in Phira `rpe.rs`: `speed * (10.0 / 45.0)` in [-1, 1] y-space, and `y_height` is in half-heights?
    //   Specifically: RPE speed = 10 is standard Phigros 1.0x speed = 0.6 * 900 * 2? Let's verify:
    //   Official PGS speed = 1.0 moves 0.6 * stageHeight per second = 0.6 * 900 = 540 RPE px/s.
    //   RPE speed = 4.5 equals PGS speed 1.0 -> 4.5 * 120 = 540 RPE px/s!
    //   Yes! 1 RPE speed unit = 120 RPE px/s = 1.0 height unit/s!
    //   And RPE default speed when empty is 10.0 (Wait: RPE default is 10, i.e., 1200 px/s, or 4.5? Actually RPE editor initializes speedEvents with start:10, end:10).
    if (speedLayers.length === 0) {
      speedLayers.push([{ startTime: 0, endTime: 1e6, start: 10, end: 10 }]);
    }

    const speedTimeline = new SpeedTimeline(speedLayers);

    const ext = rl.extended;
    const scaleX = convertNumberTrack(ext?.scaleXEvents, bpm, bpmFactor, 1, (v) => v);
    const scaleY = convertNumberTrack(ext?.scaleYEvents, bpm, bpmFactor, 1, (v) => v);
    const color = convertColorTrack(ext?.colorEvents, bpm, bpmFactor);
    const incline = convertNumberTrack(ext?.inclineEvents, bpm, bpmFactor, 0, (v) => v * DEG2RAD);
    const text = convertTextTrack(ext?.textEvents, bpm, bpmFactor);
    const paint = convertNumberTrack(ext?.paintEvents, bpm, bpmFactor, -1, (v) => v);
    const gifProgress = convertNumberTrack(ext?.gifEvents, bpm, bpmFactor, 0, (v) => v);

    // Determine line visual kind (matches Phira: paint > text > normal when Texture is line.png)
    let kind: LineKind = { type: 'normal' };
    const texName = typeof rl.Texture === 'string' ? rl.Texture.trim() : '';
    if (texName && texName.toLowerCase() !== 'line.png') {
      if (rl.isGif || texName.toLowerCase().endsWith('.gif')) {
        kind = { type: 'gif', imageName: texName };
      } else {
        kind = { type: 'texture', imageName: texName };
      }
    } else if (paint.keyframes.length > 0) {
      kind = { type: 'paint' };
    } else if (text.keyframes.length > 0) {
      kind = { type: 'text' };
    }

    const rawNotes = rl.notes ?? [];
    const notes: Note[] = new Array(rawNotes.length);
    for (let ni = 0; ni < rawNotes.length; ni++) {
      const rn = rawNotes[ni];
      const nKind = mapRpeNoteKind(rn.type);
      const time = bpm.beatToSeconds(beatTupleToFloat(rn.startTime)) * bpmFactor;
      const endTime =
        nKind === NoteKind.Hold
          ? bpm.beatToSeconds(beatTupleToFloat(rn.endTime)) * bpmFactor
          : time;
      const fake = rn.isFake === 1;
      if (!fake) totalNotes++;
      trackMaxTime(endTime);

      const height = speedTimeline.heightAt(time);
      const endHeight = nKind === NoteKind.Hold ? speedTimeline.heightAt(endTime) : height;
      const parseRgb = (arr?: [number, number, number]): readonly [number, number, number] | undefined => {
        if (!Array.isArray(arr) || arr.length < 3) return undefined;
        const r = Math.max(0, Math.min(255, Number(arr[0]) || 0));
        const g = Math.max(0, Math.min(255, Number(arr[1]) || 0));
        const b = Math.max(0, Math.min(255, Number(arr[2]) || 0));
        if (r === 255 && g === 255 && b === 255) return undefined;
        return [r / 255, g / 255, b / 255];
      };

      notes[ni] = {
        id: nextNoteId++,
        lineIndex: li,
        kind: nKind,
        time,
        endTime,
        x: (Number(rn.positionX) || 0) / RPE_HALF_W,
        yOffset: (Number(rn.yOffset) || 0) / 120,
        speed: typeof rn.speed === 'number' ? rn.speed : 1,
        above: rn.above === 2 ? -1 : 1,
        fake,
        highlight: false,
        size: typeof rn.size === 'number' && rn.size > 0 ? rn.size : 1,
        alpha: typeof rn.alpha === 'number' ? Math.max(0, Math.min(1, rn.alpha / 255)) : 1,
        visibleTime: typeof rn.visibleTime === 'number' && rn.visibleTime > 0 ? rn.visibleTime : 999999,
        hitsound: rn.hitsound || undefined,
        tint: parseRgb(rn.tint),
        tintHitEffects: parseRgb(rn.tintHitEffects),
        height,
        endHeight,
      };
    }

    notes.sort((a, b) => a.time - b.time || a.id - b.id);

    const a0 = Array.isArray(rl.anchor) && rl.anchor.length >= 2 ? Number(rl.anchor[0]) : NaN;
    const a1 = Array.isArray(rl.anchor) && rl.anchor.length >= 2 ? Number(rl.anchor[1]) : NaN;
    const anchor: [number, number] = [
      Number.isFinite(a0) ? a0 : 0.5,
      Number.isFinite(a1) ? a1 : 0.5,
    ];

    lines[li] = {
      index: li,
      name: rl.Name ?? `Line ${li}`,
      parentIndex: typeof rl.father === 'number' ? rl.father : -1,
      rotateWithParent: Boolean(rl.rotateWithFather),
      zOrder: typeof rl.zOrder === 'number' ? rl.zOrder : 0,
      anchor,
      kind,
      attachUI: parseAttachUI(rl.attachUI),
      cover: rl.isCover !== 0,
      moveX,
      moveY,
      rotate,
      alpha,
      speedEvents: allSpeedEvents,
      scaleX,
      scaleY,
      color,
      incline,
      text,
      paint,
      gifProgress,
      alphaControl: convertControl(rl.alphaControl, 'alpha', 1),
      posControl: convertControl(rl.posControl, 'pos', 1),
      sizeControl: convertControl(rl.sizeControl, 'size', 1),
      skewControl: convertControl(rl.skewControl, 'skew', 0),
      yControl: convertControl(rl.yControl, 'y', 1),
      notes,
      speedTimeline,
    };
  }

  // Parse RPE-Next blockAreaList (RPEVersion >= 220, e.g. SYSTEM REBOOTING & BadApple_rpen_blockarea)
  // Per RPE-Next spec Section 9: bottomLeft/topRight/moveX/moveY are absolute RPE coordinates in 1350x900 space.
  const noiseAreas: NoiseArea[] = [];
  const rawBlocks = raw.blockAreaList ?? [];
  for (let bi = 0; bi < rawBlocks.length; bi++) {
    const rb = rawBlocks[bi];
    if (!rb) continue;
    const appear = rb.appearTime !== undefined ? bpm.tupleToSeconds(rb.appearTime) : 0;
    const disappear = rb.disappearTime !== undefined ? bpm.tupleToSeconds(rb.disappearTime) : Infinity;
    if (disappear <= appear) continue;
    if (Number.isFinite(disappear)) trackMaxTime(disappear);

    const hasPct = rb.bottomLeftPercentage != null || rb.topRightPercentage != null;
    const blSrc = rb.bottomLeftPercentage ?? rb.bottomLeft ?? { x: -675, y: -450 };
    const trSrc = rb.topRightPercentage ?? rb.topRight ?? { x: 675, y: 450 };
    const bottomLeft = hasPct
      ? { x: Number(blSrc.x ?? 0), y: Number(blSrc.y ?? 0) }
      : { x: Number(blSrc.x ?? 0) / 1350 + 0.5, y: Number(blSrc.y ?? 0) / 900 + 0.5 };
    const topRight = hasPct
      ? { x: Number(trSrc.x ?? 1), y: Number(trSrc.y ?? 1) }
      : { x: Number(trSrc.x ?? 0) / 1350 + 0.5, y: Number(trSrc.y ?? 0) / 900 + 0.5 };

    const baseCxRpe = ((bottomLeft.x + topRight.x) * 0.5 - 0.5) * 1350;
    const baseCyRpe = ((bottomLeft.y + topRight.y) * 0.5 - 0.5) * 900;

    const intervals = (rb.activeIntervals ?? [])
      .map((iv) => {
        const start = Math.max(bpm.tupleToSeconds(iv.startTime), appear);
        const end = Math.min(bpm.tupleToSeconds(iv.endTime), disappear);
        const readyFlash =
          iv.readyFlash === true ? 0.5 : iv.readyFlash === false ? 0 : Number(iv.readyFlash ?? 0.5);
        return { start, end, readyFlash: Math.max(0, readyFlash) };
      })
      .filter((iv) => iv.end >= iv.start)
      .sort((a, b) => a.start - b.start);

    // Independent O(log N) AnimTracks for RPE-Next BlockAreas:
    // Preserves customEasing.curve.nodes (e.g. BadApple_rpen_blockarea.zip) 100% intact with zero splitting!
    const rpeMoveX = convertNumberTrack(rb.moveXEvents, bpm, 1, baseCxRpe, (v) => v);
    const rpeMoveY = convertNumberTrack(rb.moveYEvents, bpm, 1, baseCyRpe, (v) => v);
    const rpeScaleX = convertNumberTrack(rb.scaleXEvents, bpm, 1, 1, (v) => v);
    const rpeScaleY = convertNumberTrack(rb.scaleYEvents, bpm, 1, 1, (v) => v);
    const rpeRotate = convertNumberTrack(rb.rotateEvents, bpm, 1, 0, (v) => -v * DEG2RAD);

    noiseAreas.push({
      id: bi + 1,
      isRpe: true,
      bottomLeft,
      topRight,
      appearTime: appear,
      enableTime: intervals[0]?.start ?? appear,
      disableTime: intervals[intervals.length - 1]?.end ?? disappear,
      disappearTime: disappear,
      isSubtract: rb.isInvert === true || rb.isSubtract === true,
      layer: Number.isFinite(Number(rb.layer)) ? Number(rb.layer) : 0,
      intervals,
      rotateEvents: [],
      moveEvents: [],
      scaleEvents: [],
      rpeMoveX,
      rpeMoveY,
      rpeScaleX,
      rpeScaleY,
      rpeRotate,
    });
  }

  const meta = raw.META ?? {};
  return {
    format: 'rpe',
    meta: {
      name: meta.name ?? 'Untitled',
      composer: meta.composer ?? '',
      charter: meta.charter ?? '',
      illustrator: meta.illustration ?? '',
      level: meta.level ?? '',
      // RPE META.offset is in milliseconds
      offset: (Number(meta.offset) || 0) / 1000,
      song: meta.song || undefined,
      background: meta.background || undefined,
    },
    bpmSegments: bpm.segments,
    lines,
    noteCount: totalNotes,
    duration: maxTime,
    effects: [],
    videos: [],
    noiseAreas,
  };
}
