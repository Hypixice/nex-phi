import { sortKeyframes } from '../core/anim.ts';
import { BpmList } from '../core/bpm.ts';
import { LINEAR_EASING } from '../core/easing.ts';
import { SpeedTimeline } from '../core/speed.ts';
import {
  NoteKind,
  type Chart,
  type JudgeLine,
  type Keyframe,
  type Note,
  type SpeedEvent,
} from '../core/types.ts';

/**
 * Clean-room PEC (Phigros Editor Chart) text format parser.
 *
 * PEC coordinate space:
 * - X in [0, 2048] -> normalized [-1, 1] via `(x / 1024) - 1`
 * - Y in [0, 1400] -> normalized [-1, 1] via `(y / 700) - 1`
 * - Rotate: clockwise degrees -> `-deg * Math.PI / 180`
 * - Alpha: 0..255 -> `a / 255`
 * - Speed: `v / 5.85 * 4.5` (~0.7692 height-units per PEC speed unit; matches Phira `pec.rs`: `v / 7.0 * 4.5` -> `0.642857 * 900/120` = `v * 0.642857`? Wait: in Phira `pec.rs`, PEC speed `v` maps to `v / 7.0 * 2.0 / 0.6` -> in RPE height units `v * 0.7714`).
 */

const DEG2RAD = Math.PI / 180;
const PEC_SPEED_TO_HEIGHT = 4.5 / 5.85;

interface PecLineBuilder {
  moveX: Keyframe<number>[];
  moveY: Keyframe<number>[];
  rotate: Keyframe<number>[];
  alpha: Keyframe<number>[];
  speeds: Array<{ time: number; value: number }>;
  notes: Array<{
    kind: NoteKind;
    time: number;
    endTime: number;
    x: number;
    above: 1 | -1;
    fake: boolean;
    speed: number;
    size: number;
  }>;
}

function getOrCreateLine(map: Map<number, PecLineBuilder>, id: number): PecLineBuilder {
  let b = map.get(id);
  if (!b) {
    b = { moveX: [], moveY: [], rotate: [], alpha: [], speeds: [], notes: [] };
    map.set(id, b);
  }
  return b;
}

function mapPecNoteKind(cmd: string): NoteKind {
  switch (cmd) {
    case 'n2':
      return NoteKind.Hold;
    case 'n3':
      return NoteKind.Flick;
    case 'n4':
      return NoteKind.Drag;
    default:
      return NoteKind.Tap;
  }
}

export function parsePecChart(text: string): Chart {
  const rawLines = text.split(/\r?\n/);
  let offsetSec = 0;
  const bpmEntries: Array<{ beat: number; bpm: number }> = [];
  const commands: string[][] = [];

  // First non-empty numeric line is offset in ms (PEC convention: `(offset - 150) / 1000` or raw ms)
  let firstLineConsumed = false;
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (!firstLineConsumed && parts.length === 1 && Number.isFinite(Number(parts[0]))) {
      offsetSec = (Number(parts[0]) - 150) / 1000;
      firstLineConsumed = true;
      continue;
    }
    firstLineConsumed = true;

    if (parts[0] === 'bp' && parts.length >= 3) {
      bpmEntries.push({ beat: Number(parts[1]) || 0, bpm: Number(parts[2]) || 120 });
    } else {
      commands.push(parts);
    }
  }

  const bpm = new BpmList(bpmEntries);
  const builders = new Map<number, PecLineBuilder>();
  let lastNote: PecLineBuilder['notes'][number] | null = null;

  for (let i = 0; i < commands.length; i++) {
    const p = commands[i];
    const cmd = p[0];

    if (cmd === 'n1' || cmd === 'n2' || cmd === 'n3' || cmd === 'n4') {
      const lineId = Number(p[1]) | 0;
      const b = getOrCreateLine(builders, lineId);
      const kind = mapPecNoteKind(cmd);
      if (kind === NoteKind.Hold) {
        const t1 = bpm.beatToSeconds(Number(p[2]) || 0);
        const t2 = bpm.beatToSeconds(Number(p[3]) || 0);
        const x = (Number(p[4]) || 0) / 1024;
        const above: 1 | -1 = Number(p[5]) === 2 ? -1 : 1;
        const fake = Number(p[6]) === 1;
        lastNote = { kind, time: t1, endTime: t2, x, above, fake, speed: 1, size: 1 };
        b.notes.push(lastNote);
      } else {
        const t1 = bpm.beatToSeconds(Number(p[2]) || 0);
        const x = (Number(p[3]) || 0) / 1024;
        const above: 1 | -1 = Number(p[4]) === 2 ? -1 : 1;
        const fake = Number(p[5]) === 1;
        lastNote = { kind, time: t1, endTime: t1, x, above, fake, speed: 1, size: 1 };
        b.notes.push(lastNote);
      }
    } else if (cmd === '#' && lastNote) {
      lastNote.speed = Number(p[1]) || 1;
    } else if (cmd === '&' && lastNote) {
      lastNote.size = Number(p[1]) || 1;
    } else if (cmd === 'cv') {
      const b = getOrCreateLine(builders, Number(p[1]) | 0);
      b.speeds.push({
        time: bpm.beatToSeconds(Number(p[2]) || 0),
        value: (Number(p[3]) || 0) * PEC_SPEED_TO_HEIGHT,
      });
    } else if (cmd === 'cp') {
      const b = getOrCreateLine(builders, Number(p[1]) | 0);
      const t = bpm.beatToSeconds(Number(p[2]) || 0);
      const x = (Number(p[3]) || 0) / 1024 - 1;
      const y = (Number(p[4]) || 0) / 700 - 1;
      b.moveX.push({ startTime: t, endTime: t, start: x, end: x, easing: LINEAR_EASING });
      b.moveY.push({ startTime: t, endTime: t, start: y, end: y, easing: LINEAR_EASING });
    } else if (cmd === 'cd') {
      const b = getOrCreateLine(builders, Number(p[1]) | 0);
      const t = bpm.beatToSeconds(Number(p[2]) || 0);
      const r = -(Number(p[3]) || 0) * DEG2RAD;
      b.rotate.push({ startTime: t, endTime: t, start: r, end: r, easing: LINEAR_EASING });
    } else if (cmd === 'ca') {
      const b = getOrCreateLine(builders, Number(p[1]) | 0);
      const t = bpm.beatToSeconds(Number(p[2]) || 0);
      const a = Math.max(0, Number(p[3]) || 0) / 255;
      b.alpha.push({ startTime: t, endTime: t, start: a, end: a, easing: LINEAR_EASING });
    } else if (cmd === 'cm') {
      const b = getOrCreateLine(builders, Number(p[1]) | 0);
      const t1 = bpm.beatToSeconds(Number(p[2]) || 0);
      const t2 = bpm.beatToSeconds(Number(p[3]) || 0);
      const x = (Number(p[4]) || 0) / 1024 - 1;
      const y = (Number(p[5]) || 0) / 700 - 1;
      const easing = { type: Number(p[6]) || 1 };
      b.moveX.push({ startTime: t1, endTime: t2, start: NaN, end: x, easing });
      b.moveY.push({ startTime: t1, endTime: t2, start: NaN, end: y, easing });
    } else if (cmd === 'cr') {
      const b = getOrCreateLine(builders, Number(p[1]) | 0);
      const t1 = bpm.beatToSeconds(Number(p[2]) || 0);
      const t2 = bpm.beatToSeconds(Number(p[3]) || 0);
      const r = -(Number(p[4]) || 0) * DEG2RAD;
      const easing = { type: Number(p[5]) || 1 };
      b.rotate.push({ startTime: t1, endTime: t2, start: NaN, end: r, easing });
    } else if (cmd === 'cf') {
      const b = getOrCreateLine(builders, Number(p[1]) | 0);
      const t1 = bpm.beatToSeconds(Number(p[2]) || 0);
      const t2 = bpm.beatToSeconds(Number(p[3]) || 0);
      const a = Math.max(0, Number(p[4]) || 0) / 255;
      b.alpha.push({ startTime: t1, endTime: t2, start: NaN, end: a, easing: LINEAR_EASING });
    }
  }

  // Resolve chained NaN starts (cm/cr/cf start from previous event's end value)
  const resolveChained = (kfs: Keyframe<number>[], initial: number): Keyframe<number>[] => {
    sortKeyframes(kfs);
    let prev = initial;
    for (let i = 0; i < kfs.length; i++) {
      if (Number.isNaN(kfs[i].start)) {
        kfs[i].start = prev;
      }
      prev = kfs[i].end;
    }
    return kfs;
  };

  const maxLineId = builders.size > 0 ? Math.max(...builders.keys()) : -1;
  const lines: JudgeLine[] = [];
  let nextNoteId = 1;
  let totalNotes = 0;
  let maxTime = 0;

  for (let id = 0; id <= maxLineId; id++) {
    const b = builders.get(id);
    if (!b) continue;

    b.speeds.sort((a, c) => a.time - c.time);
    const speedEvents: SpeedEvent[] = [];
    for (let i = 0; i < b.speeds.length; i++) {
      const cur = b.speeds[i];
      const nextTime = i + 1 < b.speeds.length ? b.speeds[i + 1].time : 1e6;
      speedEvents.push({
        startTime: cur.time,
        endTime: nextTime,
        start: cur.value,
        end: cur.value,
        easing: LINEAR_EASING,
      });
    }
    if (speedEvents.length === 0) {
      speedEvents.push({
        startTime: 0,
        endTime: 1e6,
        start: 10 * PEC_SPEED_TO_HEIGHT,
        end: 10 * PEC_SPEED_TO_HEIGHT,
        easing: LINEAR_EASING,
      });
    }
    const speedTimeline = new SpeedTimeline([speedEvents]);

    const lineIdx = lines.length;
    const notes: Note[] = b.notes.map((n) => {
      if (!n.fake) totalNotes++;
      if (n.endTime > maxTime) maxTime = n.endTime;
      return {
        id: nextNoteId++,
        lineIndex: lineIdx,
        kind: n.kind,
        time: n.time,
        endTime: n.endTime,
        x: n.x,
        yOffset: 0,
        speed: n.speed,
        above: n.above,
        fake: n.fake,
        highlight: false,
        size: n.size,
        alpha: 1,
        visibleTime: 999999,
        height: speedTimeline.heightAt(n.time),
        endHeight: n.kind === NoteKind.Hold ? speedTimeline.heightAt(n.endTime) : speedTimeline.heightAt(n.time),
      };
    });
    notes.sort((a, c) => a.time - c.time || a.id - c.id);

    lines.push({
      index: lineIdx,
      name: `PEC Line ${id}`,
      parentIndex: -1,
      rotateWithParent: false,
      zOrder: 0,
      anchor: [0.5, 0.5],
      kind: { type: 'normal' },
      cover: true,
      moveX: [{ keyframes: resolveChained(b.moveX, 0), defaultValue: 0 }],
      moveY: [{ keyframes: resolveChained(b.moveY, 0), defaultValue: 0 }],
      rotate: [{ keyframes: resolveChained(b.rotate, 0), defaultValue: 0 }],
      alpha: [{ keyframes: resolveChained(b.alpha, 1), defaultValue: 1 }],
      speedEvents,
      scaleX: { keyframes: [], defaultValue: 1 },
      scaleY: { keyframes: [], defaultValue: 1 },
      color: { keyframes: [], defaultValue: [1, 1, 1] },
      incline: { keyframes: [], defaultValue: 0 },
      text: { keyframes: [], defaultValue: '' },
      paint: { keyframes: [], defaultValue: -1 },
      gifProgress: { keyframes: [], defaultValue: 0 },
      notes,
      speedTimeline,
    });
  }

  return {
    format: 'pec',
    meta: {
      name: 'Untitled',
      composer: '',
      charter: '',
      illustrator: '',
      level: '',
      offset: offsetSec,
    },
    bpmSegments: bpm.segments,
    lines,
    noteCount: totalNotes,
    duration: maxTime,
    effects: [],
    videos: [],
    noiseAreas: [],
  };
}
