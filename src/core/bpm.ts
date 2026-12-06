import type { BpmSegment } from './types.ts';

export type BeatTuple = readonly [number, number, number];

/** Convert RPE beat triple [whole, num, den] to exact float64 beat number. */
export function beatTupleToFloat(beat: BeatTuple | number): number {
  if (typeof beat === 'number') return beat;
  const whole = Number(beat[0]) || 0;
  const num = Number(beat[1]) || 0;
  const den = Number(beat[2]) || 1;
  return whole + (den !== 0 ? num / den : 0);
}

/**
 * Exact float64 BPM timeline supporting O(log N) beat <-> seconds conversion.
 * Never quantizes beats to 1/32 ticks.
 */
export class BpmList {
  public readonly segments: BpmSegment[];

  constructor(rawEntries: Array<{ beat: number; bpm: number }>) {
    const sorted = rawEntries
      .filter((e) => Number.isFinite(e.beat) && Number.isFinite(e.bpm) && e.bpm > 0)
      .slice()
      .sort((a, b) => a.beat - b.beat);

    if (sorted.length === 0) {
      this.segments = [{ startBeat: 0, startTime: 0, bpm: 120 }];
      return;
    }

    // Deduplicate identical startBeat (keep last, matching RPE/Phira behavior)
    const dedup: Array<{ beat: number; bpm: number }> = [];
    for (const entry of sorted) {
      if (dedup.length > 0 && Math.abs(dedup[dedup.length - 1].beat - entry.beat) < 1e-9) {
        dedup[dedup.length - 1] = entry;
      } else {
        dedup.push(entry);
      }
    }

    const segs: BpmSegment[] = [];
    let currentTime = 0;
    // Handle first segment starting at non-zero beat
    if (dedup[0].beat > 0) {
      currentTime = (dedup[0].beat * 60) / dedup[0].bpm;
    } else if (dedup[0].beat < 0) {
      currentTime = (dedup[0].beat * 60) / dedup[0].bpm;
    }

    segs.push({
      startBeat: dedup[0].beat,
      startTime: currentTime,
      bpm: dedup[0].bpm,
    });

    for (let i = 1; i < dedup.length; i++) {
      const prev = segs[i - 1];
      const deltaBeat = dedup[i].beat - prev.startBeat;
      currentTime = prev.startTime + (deltaBeat * 60) / prev.bpm;
      segs.push({
        startBeat: dedup[i].beat,
        startTime: currentTime,
        bpm: dedup[i].bpm,
      });
    }

    this.segments = segs;
  }

  /** Convert a float64 beat number to exact seconds (O(log N)). */
  beatToSeconds(beat: number): number {
    const segs = this.segments;
    let lo = 0;
    let hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].startBeat <= beat) lo = mid;
      else hi = mid - 1;
    }
    const seg = segs[lo];
    return seg.startTime + ((beat - seg.startBeat) * 60) / seg.bpm;
  }

  /** Convert RPE [whole, num, den] directly to exact seconds. */
  tupleToSeconds(tuple: BeatTuple | number): number {
    return this.beatToSeconds(beatTupleToFloat(tuple));
  }

  /** Convert exact seconds to float64 beat number (O(log N)). */
  secondsToBeat(time: number): number {
    const segs = this.segments;
    let lo = 0;
    let hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].startTime <= time) lo = mid;
      else hi = mid - 1;
    }
    const seg = segs[lo];
    return seg.startBeat + ((time - seg.startTime) * seg.bpm) / 60;
  }

  /** Return the active BPM at exact song `time` (O(log N)). */
  bpmAt(time: number): number {
    const segs = this.segments;
    let lo = 0;
    let hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].startTime <= time) lo = mid;
      else hi = mid - 1;
    }
    return segs[lo].bpm;
  }
}
