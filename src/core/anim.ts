import { evalEasing } from './easing.ts';
import type { AnimTrackData, ControlPoint, Keyframe, RGB } from './types.ts';

/**
 * Binary search the latest keyframe with `startTime <= time`.
 * Returns -1 if `time` is before the first keyframe or track is empty.
 */
function findKeyframeIndex<T>(kfs: Keyframe<T>[], time: number): number {
  const n = kfs.length;
  if (n === 0 || time < kfs[0].startTime) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (kfs[mid].startTime <= time) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Evaluate a numeric animation track at exact float64 `time` in O(log N). */
export function evalNumberTrack(track: AnimTrackData<number>, time: number): number {
  const kfs = track.keyframes;
  if (kfs.length === 0) return track.defaultValue;

  const idx = findKeyframeIndex(kfs, time);
  if (idx < 0) return kfs[0].start;

  const kf = kfs[idx];
  if (time >= kf.endTime || kf.endTime <= kf.startTime) {
    return kf.end;
  }
  const u = (time - kf.startTime) / (kf.endTime - kf.startTime);
  const e = evalEasing(kf.easing, u);
  return kf.start + (kf.end - kf.start) * e;
}

/** Evaluate additive multi-layer numeric tracks (RPE eventLayers). */
export function evalNumberLayers(tracks: AnimTrackData<number>[], time: number, fallback = 0): number {
  if (tracks.length === 0) return fallback;
  let sum = 0;
  for (let i = 0; i < tracks.length; i++) {
    sum += evalNumberTrack(tracks[i], time);
  }
  return sum;
}

/** Evaluate an RGB color track at `time` in O(log N). */
export function evalRgbTrack(track: AnimTrackData<RGB>, time: number): RGB {
  const kfs = track.keyframes;
  if (kfs.length === 0) return track.defaultValue;

  const idx = findKeyframeIndex(kfs, time);
  if (idx < 0) return kfs[0].start;

  const kf = kfs[idx];
  if (time >= kf.endTime || kf.endTime <= kf.startTime) {
    return kf.end;
  }
  const u = (time - kf.startTime) / (kf.endTime - kf.startTime);
  const e = evalEasing(kf.easing, u);
  return [
    kf.start[0] + (kf.end[0] - kf.start[0]) * e,
    kf.start[1] + (kf.end[1] - kf.start[1]) * e,
    kf.start[2] + (kf.end[2] - kf.start[2]) * e,
  ];
}

/** Strip RPE `%P%` interpolation marker from static/boundary text values. */
function stripPercentP(s: string): string {
  return s.includes('%P%') ? s.replace(/%P%/g, '') : s;
}

/** Evaluate a string/text track (supports RPE `%P%` numeric interpolation!). */
export function evalTextTrack(track: AnimTrackData<string>, time: number): string {
  const kfs = track.keyframes;
  if (kfs.length === 0) return track.defaultValue;

  const idx = findKeyframeIndex(kfs, time);
  // Before the first textEvent's startTime, a text line shows empty string (Phira/RPE spec)
  if (idx < 0) return track.defaultValue;

  const kf = kfs[idx];
  if (time >= kf.endTime || kf.endTime <= kf.startTime) {
    return stripPercentP(kf.end);
  }

  // RPE %P% numeric interpolation syntax (supports integers, floats, and zero-padding)
  if (kf.start.includes('%P%') && kf.end.includes('%P%')) {
    const sRaw = kf.start.replace('%P%', '').trim();
    const eRaw = kf.end.replace('%P%', '').trim();
    const sNum = parseFloat(sRaw);
    const eNum = parseFloat(eRaw);
    if (Number.isFinite(sNum) && Number.isFinite(eNum)) {
      const u = (time - kf.startTime) / (kf.endTime - kf.startTime);
      const val = sNum + (eNum - sNum) * evalEasing(kf.easing, u);
      const isInt = !sRaw.includes('.') && !eRaw.includes('.');
      if (isInt) {
        const rounded = Math.round(val);
        const padLen =
          /^0\d+$/.test(sRaw) || /^0\d+$/.test(eRaw)
            ? Math.max(sRaw.length, eRaw.length)
            : 0;
        if (padLen > 0 && rounded >= 0) {
          return String(rounded).padStart(padLen, '0');
        }
        return String(rounded);
      }
      const sDec = sRaw.includes('.') ? sRaw.split('.')[1].length : 0;
      const eDec = eRaw.includes('.') ? eRaw.split('.')[1].length : 0;
      return val.toFixed(Math.max(1, sDec, eDec));
    }
  }

  // Prefix-slice text typing animation (Phira/RPE convention when one is prefix of the other)
  if (kf.start !== kf.end) {
    const u = (time - kf.startTime) / (kf.endTime - kf.startTime);
    const e = evalEasing(kf.easing, u);
    if (kf.end.startsWith(kf.start)) {
      const len = Math.round(kf.start.length + (kf.end.length - kf.start.length) * e);
      return kf.end.slice(0, len);
    }
    if (kf.start.startsWith(kf.end)) {
      const len = Math.round(kf.start.length + (kf.end.length - kf.start.length) * e);
      return kf.start.slice(0, len);
    }
  }

  return stripPercentP(kf.start);
}

/** Evaluate a vector/number shader uniform track. */
export function evalUniformTrack(
  track: AnimTrackData<number | number[]>,
  time: number,
): number | number[] {
  const kfs = track.keyframes;
  if (kfs.length === 0) return track.defaultValue;

  const idx = findKeyframeIndex(kfs, time);
  if (idx < 0) return kfs[0].start;

  const kf = kfs[idx];
  if (time >= kf.endTime || kf.endTime <= kf.startTime) {
    return kf.end;
  }
  const u = (time - kf.startTime) / (kf.endTime - kf.startTime);
  const e = evalEasing(kf.easing, u);

  if (typeof kf.start === 'number' && typeof kf.end === 'number') {
    return kf.start + (kf.end - kf.start) * e;
  }
  if (Array.isArray(kf.start) && Array.isArray(kf.end)) {
    const out = new Array<number>(kf.start.length);
    for (let i = 0; i < kf.start.length; i++) {
      const s = kf.start[i] ?? 0;
      const d = kf.end[i] ?? s;
      out[i] = s + (d - s) * e;
    }
    return out;
  }
  return kf.start;
}

/**
 * Evaluate an RPE note control curve (`alphaControl`, `posControl`, `sizeControl`, `skewControl`, `yControl`).
 * Control points are sorted by `x` (distance from judge line in height units) descending or ascending;
 * we normalize to ascending `x` during parsing.
 */
export function evalControlCurve(
  points: ControlPoint[] | undefined,
  dist: number,
  defaultValue: number,
): number {
  if (!points || points.length === 0) return defaultValue;
  const n = points.length;
  if (dist <= points[0].x) return points[0].value;
  if (dist >= points[n - 1].x) return points[n - 1].value;

  let lo = 0;
  let hi = n - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].x <= dist) lo = mid;
    else hi = mid;
  }
  const p0 = points[lo];
  const p1 = points[lo + 1];
  const span = p1.x - p0.x;
  if (Math.abs(span) < 1e-12) return p1.value;
  const u = (dist - p0.x) / span;
  const e = evalEasing(p0.easing, u);
  return p0.value + (p1.value - p0.value) * e;
}

/** Sort keyframes by startTime ascending (stable). */
export function sortKeyframes<T>(kfs: Keyframe<T>[]): Keyframe<T>[] {
  return kfs.sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);
}
