import { sortKeyframes } from '../core/anim.ts';
import { LINEAR_EASING } from '../core/easing.ts';
import { SpeedTimeline } from '../core/speed.ts';
import {
  NoteKind,
  type Chart,
  type JudgeLine,
  type Keyframe,
  type NoiseArea,
  type Note,
  type SpeedEvent,
} from '../core/types.ts';

/**
 * Official Phigros JSON (PGS formatVersion 1 & 3) clean-room parser.
 *
 * Units:
 * - PGS tick = 1/32 beat, so `seconds = tick * (1.875 / bpm)`.
 * - PGS x in [0, 1] -> normalized [-1, 1] via `x * 2 - 1`.
 * - PGS y in [0, 1] -> normalized [-1, 1] via `y * 2 - 1`.
 * - PGS note positionX is in 0.05625 * stageWidth units -> in [-1, 1] half-width units: `positionX * 0.1125`.
 * - PGS speed = 1.0 moves 0.6 * stageHeight per second = 540 RPE px/s = 4.5 height units/s!
 * - PGS rotate is CCW degrees -> `deg * Math.PI / 180`.
 */

const DEG2RAD = Math.PI / 180;
const PGS_SPEED_TO_HEIGHT = 4.5; // 540 / 120
const PGS_NOTE_X_SCALE = 0.1125; // 0.05625 * 2 (half-width units)

interface RawPgsEvent {
  startTime: number;
  endTime: number;
  start: number;
  end: number;
  start2?: number;
  end2?: number;
}

interface RawPgsSpeedEvent {
  startTime: number;
  endTime: number;
  value: number;
}

interface RawPgsNote {
  type: number;
  time: number;
  positionX: number;
  holdTime: number;
  speed: number;
  floorPosition?: number;
}

interface RawPgsLine {
  bpm: number;
  notesAbove?: RawPgsNote[];
  notesBelow?: RawPgsNote[];
  speedEvents?: RawPgsSpeedEvent[];
  judgeLineMoveEvents?: RawPgsEvent[];
  judgeLineRotateEvents?: RawPgsEvent[];
  judgeLineDisappearEvents?: RawPgsEvent[];
}

interface RawPgsBlockArea {
  topRightPercentage?: { x?: number; y?: number };
  bottomLeftPercentage?: { x?: number; y?: number };
  appearTime?: number;
  enableTime?: number;
  disableTime?: number;
  disappearTime?: number;
  isSubtract?: boolean;
  isInvert?: boolean;
  layer?: number;
  moveEvents?: Array<{
    endPosition?: { x?: number; y?: number };
    time?: number;
    easeTypeX?: number;
    easeTypeY?: number;
  }>;
  rotateEvents?: Array<{
    anchor?: { x?: number; y?: number };
    time?: number;
    easeType?: number;
    rotation?: number;
  }>;
  scaleEvents?: Array<{
    anchor?: { x?: number; y?: number };
    time?: number;
    scale?: { x?: number; y?: number };
    easeTypeX?: number;
    easeTypeY?: number;
  }>;
}

interface RawPgsChart {
  formatVersion?: number;
  offset?: number;
  judgeLineList?: RawPgsLine[];
  blockAreaList?: RawPgsBlockArea[];
}

function mapPgsNoteKind(t: number): NoteKind {
  // Official PGS: 1=Tap, 2=Drag, 3=Hold, 4=Flick
  switch (t) {
    case 2:
      return NoteKind.Drag;
    case 3:
      return NoteKind.Hold;
    case 4:
      return NoteKind.Flick;
    default:
      return NoteKind.Tap;
  }
}

export function parsePgsChart(raw: RawPgsChart): Chart {
  const version = Number(raw.formatVersion) || 3;
  const rawLines = raw.judgeLineList ?? [];
  const lines: JudgeLine[] = new Array(rawLines.length);

  let nextNoteId = 1;
  let totalNotes = 0;
  let maxTime = 0;
  let firstBpm = 120;

  const trackMax = (t: number) => {
    if (Number.isFinite(t) && t > maxTime && t < 1e7) maxTime = t;
  };

  for (let li = 0; li < rawLines.length; li++) {
    const rl = rawLines[li] ?? { bpm: 120 };
    const bpm = Number(rl.bpm) > 0 ? Number(rl.bpm) : 120;
    if (li === 0) firstBpm = bpm;
    const tickToSec = 1.875 / bpm;

    // Speed events
    const rawSpeeds = rl.speedEvents ?? [];
    const speedEvents: SpeedEvent[] = rawSpeeds.map((ev) => ({
      startTime: ev.startTime * tickToSec,
      endTime: ev.endTime * tickToSec,
      start: (Number(ev.value) || 0) * PGS_SPEED_TO_HEIGHT,
      end: (Number(ev.value) || 0) * PGS_SPEED_TO_HEIGHT,
      easing: LINEAR_EASING,
    }));
    if (speedEvents.length === 0) {
      speedEvents.push({
        startTime: 0,
        endTime: 1e6,
        start: PGS_SPEED_TO_HEIGHT,
        end: PGS_SPEED_TO_HEIGHT,
        easing: LINEAR_EASING,
      });
    }
    const speedTimeline = new SpeedTimeline([speedEvents]);

    // Move events
    const moveXKfs: Keyframe<number>[] = [];
    const moveYKfs: Keyframe<number>[] = [];
    for (const ev of rl.judgeLineMoveEvents ?? []) {
      const st = ev.startTime * tickToSec;
      const et = ev.endTime * tickToSec;
      trackMax(et);
      if (version === 1) {
        // formatVersion 1 packs X and Y into a single integer: floor(val/1000)/880, (val%1000)/520
        const sx = Math.floor(ev.start / 1000) / 880;
        const sy = (ev.start % 1000) / 520;
        const ex = Math.floor(ev.end / 1000) / 880;
        const ey = (ev.end % 1000) / 520;
        moveXKfs.push({ startTime: st, endTime: et, start: sx * 2 - 1, end: ex * 2 - 1, easing: LINEAR_EASING });
        moveYKfs.push({ startTime: st, endTime: et, start: sy * 2 - 1, end: ey * 2 - 1, easing: LINEAR_EASING });
      } else {
        moveXKfs.push({
          startTime: st,
          endTime: et,
          start: (Number(ev.start) || 0) * 2 - 1,
          end: (Number(ev.end) || 0) * 2 - 1,
          easing: LINEAR_EASING,
        });
        moveYKfs.push({
          startTime: st,
          endTime: et,
          start: (Number(ev.start2) || 0) * 2 - 1,
          end: (Number(ev.end2) || 0) * 2 - 1,
          easing: LINEAR_EASING,
        });
      }
    }

    // Rotate events (PGS is CCW degrees)
    const rotKfs: Keyframe<number>[] = (rl.judgeLineRotateEvents ?? []).map((ev) => {
      const st = ev.startTime * tickToSec;
      const et = ev.endTime * tickToSec;
      trackMax(et);
      return {
        startTime: st,
        endTime: et,
        start: (Number(ev.start) || 0) * DEG2RAD,
        end: (Number(ev.end) || 0) * DEG2RAD,
        easing: LINEAR_EASING,
      };
    });

    // Alpha events
    const alphaKfs: Keyframe<number>[] = (rl.judgeLineDisappearEvents ?? []).map((ev) => {
      const st = ev.startTime * tickToSec;
      const et = ev.endTime * tickToSec;
      trackMax(et);
      return {
        startTime: st,
        endTime: et,
        start: Number(ev.start) || 0,
        end: Number(ev.end) || 0,
        easing: LINEAR_EASING,
      };
    });

    // Notes
    const notes: Note[] = [];
    const pushNotes = (arr: RawPgsNote[] | undefined, above: 1 | -1) => {
      if (!arr) return;
      for (let i = 0; i < arr.length; i++) {
        const rn = arr[i];
        const kind = mapPgsNoteKind(rn.type);
        const time = rn.time * tickToSec;
        const holdSec = kind === NoteKind.Hold ? (Number(rn.holdTime) || 0) * tickToSec : 0;
        const endTime = time + holdSec;
        trackMax(endTime);
        totalNotes++;

        const height =
          typeof rn.floorPosition === 'number' && Number.isFinite(rn.floorPosition)
            ? rn.floorPosition * PGS_SPEED_TO_HEIGHT
            : speedTimeline.heightAt(time);
        // In official PGS, Hold length is `holdSec * note.speed * PGS_SPEED_TO_HEIGHT` (constant speed during hold!)
        // Wait: PGS Hold uses `endHeight = height + holdSec * PGS_SPEED_TO_HEIGHT` with `note.speed` applied on top,
        // or in Phira `pgs.rs`, `note.speed` multiplies the hold body as well (`height = floorPosition`, `endHeight = height + holdSec * speed`).
        // Since our renderer computes `(note.endHeight - lineHeight) * note.speed` for Hold, setting:
        //   - For Hold: `note.speed = 1` and `endHeight = height + holdSec * (rn.speed ?? 1) * PGS_SPEED_TO_HEIGHT`?
        //   - No, in official PGS, `rn.speed` for Hold is the speed AT the hit time (`speedAt(time)`), NOT a multiplier on `lineHeight`!
        //   Wait: in official PGS v3, Hold notes ALWAYS have `note.speed = currentLineSpeed` and their body length is `holdTime * note.speed`.
        //   Meanwhile `floorPosition` is already in integrated line-speed units, so `note.height - lineHeight` already accounts for line speed!
        //   Therefore for Hold in PGS: `speed = 1`, `endHeight = height + holdSec * (Number(rn.speed) || 1) * PGS_SPEED_TO_HEIGHT`.
        const isHold = kind === NoteKind.Hold;
        const noteSpeed = isHold ? 1 : Number(rn.speed) || 1;
        const endHeight = isHold
          ? height + holdSec * (Number(rn.speed) || 1) * PGS_SPEED_TO_HEIGHT
          : height;

        notes.push({
          id: nextNoteId++,
          lineIndex: li,
          kind,
          time,
          endTime,
          x: (Number(rn.positionX) || 0) * PGS_NOTE_X_SCALE,
          yOffset: 0,
          speed: noteSpeed,
          above,
          fake: false,
          highlight: false,
          size: 1,
          alpha: 1,
          visibleTime: 999999,
          height,
          endHeight,
        });
      }
    };

    pushNotes(rl.notesAbove, 1);
    pushNotes(rl.notesBelow, -1);
    notes.sort((a, b) => a.time - b.time || a.id - b.id);

    lines[li] = {
      index: li,
      name: `Line ${li}`,
      parentIndex: -1,
      rotateWithParent: false,
      zOrder: 0,
      anchor: [0.5, 0.5],
      kind: { type: 'normal' },
      cover: true,
      moveX: [{ keyframes: sortKeyframes(moveXKfs), defaultValue: 0 }],
      moveY: [{ keyframes: sortKeyframes(moveYKfs), defaultValue: 0 }],
      rotate: [{ keyframes: sortKeyframes(rotKfs), defaultValue: 0 }],
      alpha: [{ keyframes: sortKeyframes(alphaKfs), defaultValue: 1 }],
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
    };
  }

  // Parse PGS blockAreaList (Phira-AD Noise Areas with exact 3-state intervals & anchor events)
  const noiseAreas: NoiseArea[] = [];
  const rawBlocks = raw.blockAreaList ?? [];
  for (let bi = 0; bi < rawBlocks.length; bi++) {
    const rb = rawBlocks[bi];
    if (!rb) continue;
    const appear = Number.isFinite(Number(rb.appearTime)) ? Number(rb.appearTime) : 0;
    const rawEnable = Number(rb.enableTime);
    const rawDisable = Number(rb.disableTime);
    const rawDisappear = Number(rb.disappearTime);
    const enable = Number.isFinite(rawEnable) ? Math.max(rawEnable, appear) : appear;
    const disable = Number.isFinite(rawDisable)
      ? Math.max(rawDisable, enable)
      : Number.isFinite(rawDisappear)
        ? Math.max(rawDisappear, enable)
        : Infinity;
    const disappear = Number.isFinite(rawDisappear) ? Math.max(rawDisappear, disable) : Infinity;
    if (disappear <= appear) continue;
    if (Number.isFinite(disappear)) trackMax(disappear);

    const pt = (v: { x?: number; y?: number } | undefined, fx = 0.5, fy = 0.5) => ({
      x: typeof v?.x === 'number' && Number.isFinite(v.x) ? v.x : fx,
      y: typeof v?.y === 'number' && Number.isFinite(v.y) ? v.y : fy,
    });

    const rotateEvents = (rb.rotateEvents ?? [])
      .map((e) => ({
        anchor: pt(e.anchor, 0.5, 0.5),
        time: Number(e.time) || 0,
        rotation: Number(e.rotation) || 0,
        easeType: Number(e.easeType) || 0,
      }))
      .sort((a, b) => a.time - b.time);

    const moveEvents = (rb.moveEvents ?? [])
      .map((e) => ({
        endPosition: pt(e.endPosition, 0.5, 0.5),
        time: Number(e.time) || 0,
        easeTypeX: Number(e.easeTypeX) || 0,
        easeTypeY: Number(e.easeTypeY) || 0,
      }))
      .sort((a, b) => a.time - b.time);

    const scaleEvents = (rb.scaleEvents ?? [])
      .map((e) => ({
        anchor: pt(e.anchor, 0.5, 0.5),
        time: Number(e.time) || 0,
        scale: pt(e.scale, 1, 1),
        easeTypeX: Number(e.easeTypeX) || 0,
        easeTypeY: Number(e.easeTypeY) || 0,
      }))
      .sort((a, b) => a.time - b.time);

    noiseAreas.push({
      id: bi + 1,
      isRpe: false,
      bottomLeft: pt(rb.bottomLeftPercentage, 0, 0),
      topRight: pt(rb.topRightPercentage, 1, 1),
      appearTime: appear,
      enableTime: enable,
      disableTime: disable,
      disappearTime: disappear,
      isSubtract: rb.isSubtract === true || rb.isInvert === true,
      layer: Number.isFinite(Number(rb.layer)) ? Number(rb.layer) : 0,
      intervals: disable > enable ? [{ start: enable, end: disable, readyFlash: 0.5 }] : [],
      rotateEvents,
      moveEvents,
      scaleEvents,
    });
  }

  return {
    format: 'pgs',
    meta: {
      name: 'Untitled',
      composer: '',
      charter: '',
      illustrator: '',
      level: '',
      offset: Number(raw.offset) || 0,
    },
    bpmSegments: [{ startBeat: 0, startTime: 0, bpm: firstBpm }],
    lines,
    noteCount: totalNotes,
    duration: maxTime,
    effects: [],
    videos: [],
    noiseAreas,
  };
}
