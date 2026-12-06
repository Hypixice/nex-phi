import { sortKeyframes } from '../core/anim.ts';
import { BpmList, beatTupleToFloat, type BeatTuple } from '../core/bpm.ts';
import { LINEAR_EASING } from '../core/easing.ts';
import type {
  AnimTrackData,
  BpmSegment,
  ExtraEffect,
  ExtraEffectUniform,
  ExtraVideo,
  Keyframe,
  NoiseArea,
} from '../core/types.ts';

interface RawExtraEvent<T> {
  startTime: BeatTuple | number;
  endTime: BeatTuple | number;
  start: T;
  end: T;
  easingType?: number;
  easingLeft?: number;
  easingRight?: number;
}

interface RawExtraJson {
  bpm?: Array<{ time: BeatTuple | number; bpm: number }>;
  effects?: Array<{
    start: BeatTuple | number;
    end: BeatTuple | number;
    shader: string;
    global?: boolean;
    order?: number;
    vars?: Record<string, unknown>;
  }>;
  videos?: Array<{
    path: string;
    time?: BeatTuple | number;
    scale?: 'cropCenter' | 'inside' | 'fit';
    alpha?: number | RawExtraEvent<number>[];
    dim?: number | RawExtraEvent<number>[];
    zIndex?: number;
  }>;
  noiseAreas?: Array<{
    startTime: BeatTuple | number;
    endTime: BeatTuple | number;
    x?: number | RawExtraEvent<number>[];
    y?: number | RawExtraEvent<number>[];
    width?: number | RawExtraEvent<number>[];
    height?: number | RawExtraEvent<number>[];
    rotation?: number | RawExtraEvent<number>[];
    alpha?: number | RawExtraEvent<number>[];
  }>;
}

function parseScalarOrTrack(
  raw: unknown,
  bpm: BpmList,
  defaultVal: number,
  mapVal: (v: number) => number = (v) => v,
): AnimTrackData<number> {
  if (typeof raw === 'number') {
    return { keyframes: [], defaultValue: mapVal(raw) };
  }
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === 'object' && raw[0] !== null) {
    const kfs: Keyframe<number>[] = (raw as RawExtraEvent<number>[]).map((ev) => ({
      startTime: bpm.tupleToSeconds(ev.startTime),
      endTime: bpm.tupleToSeconds(ev.endTime),
      start: mapVal(Number(ev.start) || 0),
      end: mapVal(Number(ev.end) || 0),
      easing: {
        type: typeof ev.easingType === 'number' ? ev.easingType : 1,
        left: ev.easingLeft,
        right: ev.easingRight,
      },
    }));
    return { keyframes: sortKeyframes(kfs), defaultValue: defaultVal };
  }
  return { keyframes: [], defaultValue: defaultVal };
}

function parseUniform(name: string, raw: unknown, bpm: BpmList): ExtraEffectUniform | null {
  if (typeof raw === 'number') {
    return { name, kind: 'float', track: { keyframes: [], defaultValue: raw } };
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null;
    // Constant vector [x, y] or [r, g, b, a]
    if (typeof raw[0] === 'number') {
      const nums = raw.map((v) => Number(v) || 0);
      const kind = nums.length === 2 ? 'vec2' : 'vec4';
      return { name, kind, track: { keyframes: [], defaultValue: nums } };
    }
    // Animated event array
    if (typeof raw[0] === 'object' && raw[0] !== null) {
      const evs = raw as RawExtraEvent<number | number[]>[];
      const firstStart = evs[0].start;
      const isVec = Array.isArray(firstStart);
      const kind = isVec ? (firstStart.length === 2 ? 'vec2' : 'vec4') : 'float';
      const kfs: Keyframe<number | number[]>[] = evs.map((ev) => ({
        startTime: bpm.tupleToSeconds(ev.startTime),
        endTime: bpm.tupleToSeconds(ev.endTime),
        start: ev.start,
        end: ev.end,
        easing: {
          type: typeof ev.easingType === 'number' ? ev.easingType : 1,
          left: ev.easingLeft,
          right: ev.easingRight,
        },
      }));
      return {
        name,
        kind,
        track: {
          keyframes: sortKeyframes(kfs),
          defaultValue: isVec ? (firstStart as number[]) : Number(firstStart) || 0,
        },
      };
    }
  }
  return null;
}

export interface ParsedExtra {
  effects: ExtraEffect[];
  videos: ExtraVideo[];
  noiseAreas: NoiseArea[];
}

export function parseExtraJson(raw: RawExtraJson, fallbackBpmSegments: BpmSegment[]): ParsedExtra {
  const bpm =
    Array.isArray(raw.bpm) && raw.bpm.length > 0
      ? new BpmList(
          raw.bpm.map((b) => ({
            beat: beatTupleToFloat(b.time),
            bpm: Number(b.bpm) || 120,
          })),
        )
      : new BpmList(
          fallbackBpmSegments.map((s) => ({ beat: s.startBeat, bpm: s.bpm })),
        );

  const effects: ExtraEffect[] = [];
  for (const ef of raw.effects ?? []) {
    if (!ef || typeof ef.shader !== 'string') continue;
    const uniforms: ExtraEffectUniform[] = [];
    if (ef.vars && typeof ef.vars === 'object') {
      for (const [k, v] of Object.entries(ef.vars)) {
        const u = parseUniform(k, v, bpm);
        if (u) uniforms.push(u);
      }
    }
    effects.push({
      startTime: bpm.tupleToSeconds(ef.start),
      endTime: bpm.tupleToSeconds(ef.end),
      shader: ef.shader,
      global: Boolean(ef.global),
      order: typeof ef.order === 'number' ? ef.order : 0,
      uniforms,
    });
  }
  effects.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  const videos: ExtraVideo[] = [];
  for (const v of raw.videos ?? []) {
    if (!v || typeof v.path !== 'string') continue;
    videos.push({
      path: v.path,
      startTime: v.time !== undefined ? bpm.tupleToSeconds(v.time) : 0,
      scale: v.scale ?? 'cropCenter',
      alpha: parseScalarOrTrack(v.alpha, bpm, 1),
      dim: parseScalarOrTrack(v.dim, bpm, 0),
      zIndex: v.zIndex,
    });
  }

  const noiseAreas: NoiseArea[] = [];
  let nextNoiseId = 1;
  for (const na of raw.noiseAreas ?? []) {
    if (!na) continue;
    const st = bpm.tupleToSeconds(na.startTime);
    const et = bpm.tupleToSeconds(na.endTime);
    const cx = typeof na.x === 'number' ? (na.x + 1) * 0.5 : 0.5;
    const cy = typeof na.y === 'number' ? (na.y + 1) * 0.5 : 0.5;
    const hw = typeof na.width === 'number' ? Math.abs(na.width) * 0.25 : 0.175;
    const hh = typeof na.height === 'number' ? Math.abs(na.height) * 0.25 : 0.175;
    noiseAreas.push({
      id: nextNoiseId++,
      isRpe: true,
      bottomLeft: { x: cx - hw, y: cy - hh },
      topRight: { x: cx + hw, y: cy + hh },
      appearTime: st,
      enableTime: st,
      disableTime: et,
      disappearTime: et,
      isSubtract: false,
      layer: 0,
      intervals: [{ start: st, end: et, readyFlash: 0.5 }],
      rotateEvents: [],
      moveEvents: [],
      scaleEvents: [],
    });
  }

  // Keep LINEAR_EASING referenced cleanly if needed in future extensions
  void LINEAR_EASING;

  return { effects, videos, noiseAreas };
}
