import type { SpeedEvent } from './types.ts';

interface SpeedSegment {
  startTime: number;
  endTime: number;
  startSpeed: number;
  endSpeed: number;
  /** Exact accumulated height at `startTime` (float64). */
  startHeight: number;
}

/**
 * Exact float64 piecewise-linear speed timeline with O(log N) height integral evaluation.
 *
 * Key invariants (solving every sim-phi speed bug by construction):
 * - Zero beat quantization: events at 1/64-beat or 1/192-beat precision (e.g. 9999 teleports)
 *   are preserved verbatim.
 * - Pure float64 arithmetic: zero float32 floorPosition drift even on 14-minute charts.
 * - Multi-layer RPE speed events are summed cleanly on exact event boundary breakpoints.
 * - Supports negative speeds, zero speeds, and arbitrary instantaneous jumps.
 */
export class SpeedTimeline {
  private readonly segments: SpeedSegment[];
  private readonly tailTime: number;
  private readonly tailSpeed: number;
  private readonly tailHeight: number;
  private readonly initialSpeed: number;

  constructor(layers: SpeedEvent[][]) {
    const activeLayers = layers.filter((l) => l.length > 0);
    if (activeLayers.length === 0) {
      this.segments = [];
      this.initialSpeed = 1;
      this.tailTime = 0;
      this.tailSpeed = 1;
      this.tailHeight = 0;
      return;
    }

    // Sort each layer by startTime ascending
    for (const layer of activeLayers) {
      layer.sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);
    }

    // Collect all unique breakpoint timestamps across all layers
    const timeSet: number[] = [];
    for (const layer of activeLayers) {
      for (let i = 0; i < layer.length; i++) {
        timeSet.push(layer[i].startTime, layer[i].endTime);
      }
    }
    timeSet.sort((a, b) => a - b);

    const times: number[] = [];
    for (let i = 0; i < timeSet.length; i++) {
      const t = timeSet[i];
      if (times.length === 0 || t - times[times.length - 1] > 1e-12) {
        times.push(t);
      }
    }

    // Helper: evaluate a single sorted speed layer at left-limit (t+) or right-limit (t-)
    const evalLayerAt = (layer: SpeedEvent[], t: number, side: 'right' | 'left'): number => {
      // Binary search last event with startTime <= t (for 'right') or startTime < t (for 'left')
      let lo = 0;
      let hi = layer.length - 1;
      let idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const cond = side === 'right' ? layer[mid].startTime <= t + 1e-12 : layer[mid].startTime < t - 1e-12;
        if (cond) {
          idx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (idx < 0) return layer[0].startTime > 1e-9 ? 0 : layer[0].start;
      const ev = layer[idx];
      if (t >= ev.endTime - 1e-12 || ev.endTime <= ev.startTime + 1e-12) {
        return ev.end;
      }
      if (t <= ev.startTime + 1e-12) {
        return ev.start;
      }
      const u = (t - ev.startTime) / (ev.endTime - ev.startTime);
      return ev.start + (ev.end - ev.start) * u;
    };

    const sumLayersAt = (t: number, side: 'right' | 'left'): number => {
      let s = 0;
      for (let i = 0; i < activeLayers.length; i++) {
        s += evalLayerAt(activeLayers[i], t, side);
      }
      return s;
    };

    this.initialSpeed = sumLayersAt(times[0], 'left');
    let h = times[0] * this.initialSpeed;
    const segs: SpeedSegment[] = [];

    for (let i = 0; i < times.length - 1; i++) {
      const t0 = times[i];
      const t1 = times[i + 1];
      const dt = t1 - t0;
      if (dt <= 1e-12) continue;

      const s0 = sumLayersAt(t0, 'right');
      const s1 = sumLayersAt(t1, 'left');
      segs.push({
        startTime: t0,
        endTime: t1,
        startSpeed: s0,
        endSpeed: s1,
        startHeight: h,
      });
      h += 0.5 * (s0 + s1) * dt;
    }

    this.segments = segs;
    this.tailTime = times[times.length - 1];
    this.tailSpeed = sumLayersAt(this.tailTime, 'right');
    this.tailHeight = h;
  }

  /**
   * Exact float64 height integral `∫_0^t speed(τ) dτ` in O(log N).
   */
  heightAt(time: number): number {
    const segs = this.segments;
    const n = segs.length;
    if (n === 0) {
      return this.tailHeight + (time - this.tailTime) * this.tailSpeed;
    }

    if (time <= segs[0].startTime) {
      return segs[0].startHeight + (time - segs[0].startTime) * this.initialSpeed;
    }
    if (time >= this.tailTime) {
      return this.tailHeight + (time - this.tailTime) * this.tailSpeed;
    }

    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].startTime <= time) lo = mid;
      else hi = mid - 1;
    }

    const seg = segs[lo];
    const dt = time - seg.startTime;
    const span = seg.endTime - seg.startTime;
    const u = span > 1e-12 ? dt / span : 0;
    const sAtT = seg.startSpeed + (seg.endSpeed - seg.startSpeed) * u;
    return seg.startHeight + 0.5 * (seg.startSpeed + sAtT) * dt;
  }

  /** Instantaneous speed at `time`. */
  speedAt(time: number): number {
    const segs = this.segments;
    const n = segs.length;
    if (n === 0) return this.tailSpeed;
    if (time < segs[0].startTime) return this.initialSpeed;
    if (time >= this.tailTime) return this.tailSpeed;

    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].startTime <= time) lo = mid;
      else hi = mid - 1;
    }
    const seg = segs[lo];
    const span = seg.endTime - seg.startTime;
    const u = span > 1e-12 ? (time - seg.startTime) / span : 0;
    return seg.startSpeed + (seg.endSpeed - seg.startSpeed) * u;
  }
}
