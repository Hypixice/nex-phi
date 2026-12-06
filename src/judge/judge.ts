import { evalControlCurve } from '../core/anim.ts';
import {
  JudgeStatus,
  NoteKind,
  type Chart,
  type Note,
  type PlayConfig,
  type PlayResult,
} from '../core/types.ts';
import { isPointBlockedByNoise } from '../render/noise.ts';
import type { LineWorldPose } from '../render/renderer.ts';
import type { InputManager, PointerState } from './input.ts';

/** Standard Phira / Phigros judgement windows (seconds). */
export const JUDGE_PERFECT = 0.08;
export const JUDGE_GOOD = 0.16;
export const JUDGE_BAD = 0.18;
export const HOLD_UP_TOLERANCE = 0.2;
export const LANE_HIT_HALF_WIDTH = 0.22; // Generous Phira-like horizontal lane tolerance
export const FLICK_SPEED_THRESHOLD = 0.01;

export interface JudgeCallbacks {
  onHit?: (note: Note, perfect: boolean, worldX: number, worldY: number, rot: number, skipSfx?: boolean) => void;
  /** Pre-schedule hitsound directly at exact `note.time` on WebAudio hardware timeline (0ms outputLatency lag!). */
  onScheduleSfx?: (note: Note) => void;
  onHoldTick?: (note: Note, worldX: number, worldY: number, rot: number) => void;
  onBad?: (note: Note, worldX: number, worldY: number, rot: number) => void;
}

/**
 * Phira-aligned Judgement Engine.
 * - Supports Autoplay, Multitouch/Mouse, and Phira-style Keyboard Play.
 * - Exact Phigros scoring (900k accuracy + 100k max-combo, 1,000,000 for AP).
 * - Noise Area hit-blocking when `config.noiseMechanic` is enabled.
 */
export class JudgeEngine {
  private chart: Chart | null = null;
  public noteStatuses: Uint8Array = new Uint8Array(0);
  /** Phira-style Pre-judge buffer for Drag & Flick (1 = pre-judged, settles Perfect at note.time). */
  private notePreJudged: Uint8Array = new Uint8Array(0);
  private noteSfxScheduled: Uint8Array = new Uint8Array(0);
  private holdHeadPerfect: Uint8Array = new Uint8Array(0);
  private holdLastFxTime: Float64Array = new Float64Array(0);

  public perfect = 0;
  public good = 0;
  public bad = 0;
  public miss = 0;
  public early = 0;
  public late = 0;
  public combo = 0;
  public maxCombo = 0;

  private offsetsMs: number[] = [];
  private realNotes: Note[] = [];
  private activeCursor = 0;

  public reset(chart: Chart): void {
    this.chart = chart;
    let maxId = 0;
    const real: Note[] = [];
    for (let i = 0; i < chart.lines.length; i++) {
      const notes = chart.lines[i].notes;
      for (let j = 0; j < notes.length; j++) {
        const n = notes[j];
        if (n.id > maxId) maxId = n.id;
        if (!n.fake) real.push(n);
      }
    }
    real.sort((a, b) => a.time - b.time || a.id - b.id);
    this.realNotes = real;
    this.activeCursor = 0;
    this.noteStatuses = new Uint8Array(maxId + 1);
    this.notePreJudged = new Uint8Array(maxId + 1);
    this.noteSfxScheduled = new Uint8Array(maxId + 1);
    this.holdHeadPerfect = new Uint8Array(maxId + 1);
    this.holdLastFxTime = new Float64Array(maxId + 1);

    this.perfect = 0;
    this.good = 0;
    this.bad = 0;
    this.miss = 0;
    this.early = 0;
    this.late = 0;
    this.combo = 0;
    this.maxCombo = 0;
    this.offsetsMs = [];
  }

  /** Skip notes before `startTime` (used in Practice Mode). */
  public skipBefore(startTime: number): void {
    for (let i = 0; i < this.realNotes.length; i++) {
      const n = this.realNotes[i];
      if (n.endTime < startTime) {
        this.noteStatuses[n.id] = JudgeStatus.Perfect;
      }
    }
  }

  public get comboState(): 'ap' | 'fc' | 'normal' {
    if (this.bad === 0 && this.miss === 0) {
      return this.good === 0 ? 'ap' : 'fc';
    }
    return 'normal';
  }

  public get score(): number {
    const total = this.chart?.noteCount ?? 0;
    if (total <= 0) return 0;
    if (this.perfect === total) return 1000000;
    const accPart = ((this.perfect + this.good * 0.65) / total) * 900000;
    const comboPart = (this.maxCombo / total) * 100000;
    return Math.round(accPart + comboPart);
  }

  public get accuracy(): number {
    const judged = this.perfect + this.good + this.bad + this.miss;
    if (judged <= 0) return 1;
    return (this.perfect + this.good * 0.65) / judged;
  }

  public getResult(): PlayResult {
    const total = this.chart?.noteCount ?? 0;
    const score = this.score;
    const accuracy = total > 0 ? (this.perfect + this.good * 0.65) / total : 1;
    const fullCombo = this.bad === 0 && this.miss === 0 && this.perfect + this.good === total && total > 0;
    const allPerfect = fullCombo && this.good === 0;

    let grade: PlayResult['grade'] = 'F';
    if (allPerfect && score >= 1000000) grade = 'phi';
    else if (score >= 960000) grade = 'V';
    else if (score >= 920000) grade = 'S';
    else if (score >= 880000) grade = 'A';
    else if (score >= 820000) grade = 'B';
    else if (score >= 700000) grade = 'C';

    let avgOffsetMs = 0;
    let stdDevMs = 0;
    if (this.offsetsMs.length > 0) {
      let sum = 0;
      for (let i = 0; i < this.offsetsMs.length; i++) sum += this.offsetsMs[i];
      avgOffsetMs = sum / this.offsetsMs.length;
      let vSum = 0;
      for (let i = 0; i < this.offsetsMs.length; i++) {
        const d = this.offsetsMs[i] - avgOffsetMs;
        vSum += d * d;
      }
      stdDevMs = Math.sqrt(vSum / this.offsetsMs.length);
    }

    return {
      score,
      accuracy,
      maxCombo: this.maxCombo,
      perfect: this.perfect,
      good: this.good,
      bad: this.bad,
      miss: this.miss,
      early: this.early,
      late: this.late,
      totalNotes: total,
      fullCombo,
      allPerfect,
      grade,
      avgOffsetMs,
      stdDevMs,
    };
  }

  public dumpJudge(): Record<string, unknown> {
    return {
      ...this.getResult(),
      combo: this.combo,
      judged: this.perfect + this.good + this.bad + this.miss,
      remaining: Math.max(0, (this.chart?.noteCount ?? 0) - (this.perfect + this.good + this.bad + this.miss)),
    };
  }

  private recordJudge(status: JudgeStatus, deltaSec?: number): void {
    if (status === JudgeStatus.Perfect) {
      this.perfect++;
      this.combo++;
      if (this.combo > this.maxCombo) this.maxCombo = this.combo;
    } else if (status === JudgeStatus.Good) {
      this.good++;
      this.combo++;
      if (this.combo > this.maxCombo) this.maxCombo = this.combo;
    } else if (status === JudgeStatus.Bad) {
      this.bad++;
      this.combo = 0;
    } else if (status === JudgeStatus.Miss) {
      this.miss++;
      this.combo = 0;
    }

    if (typeof deltaSec === 'number') {
      const ms = deltaSec * 1000;
      this.offsetsMs.push(ms);
      if (status === JudgeStatus.Good || status === JudgeStatus.Bad) {
        if (deltaSec < 0) this.early++;
        else this.late++;
      }
    }
  }

  private noteWorldPos(
    note: Note,
    pose: LineWorldPose | undefined,
    aspect: number,
  ): { x: number; y: number; rot: number } {
    if (!pose) return { x: note.x * aspect, y: 0, rot: 0 };
    const lx = note.x * aspect;
    const wx = pose.x * aspect + lx * pose.cos;
    const wy = pose.y + lx * pose.sin;
    return { x: wx, y: wy, rot: pose.rot };
  }

  private noteCurrentWorldPos(
    note: Note,
    pose: LineWorldPose | undefined,
    time: number,
    aspect: number,
  ): { x: number; y: number; rot: number } {
    if (!pose || !this.chart) return this.noteWorldPos(note, pose, aspect);
    const line = this.chart.lines[note.lineIndex];
    const lineHeight = line?.speedTimeline ? line.speedTimeline.heightAt(time) : 0;
    const rawDist = (note.height - lineHeight) * note.speed + note.yOffset;
    const absDist = Math.abs(rawDist);
    const ctrlY = line ? evalControlCurve(line.yControl, absDist, 1) : 1;
    const ctrlPos = line ? evalControlCurve(line.posControl, absDist, 1) : 1;
    const lx = note.x * aspect * ctrlPos;
    const ly = rawDist * ctrlY * (120 / 450) * note.above;
    const wx = pose.x * aspect + lx * pose.cos - ly * pose.sin;
    const wy = pose.y + lx * pose.sin + ly * pose.cos;
    return { x: wx, y: wy, rot: pose.rot };
  }

  private pointerLaneDist(
    p: PointerState,
    note: Note,
    pose: LineWorldPose | undefined,
    time: number,
    aspect: number,
  ): number | null {
    const halfWidth = Math.max(
      LANE_HIT_HALF_WIDTH,
      LANE_HIT_HALF_WIDTH * Math.min(2.5, note.size > 0 ? note.size : 1),
    );
    let noteX = note.x * aspect;
    if (this.chart) {
      const line = this.chart.lines[note.lineIndex];
      if (line && line.posControl && line.posControl.length > 0) {
        const lineHeight = line.speedTimeline ? line.speedTimeline.heightAt(time) : 0;
        const absDist = Math.abs((note.height - lineHeight) * note.speed + note.yOffset);
        noteX *= evalControlCurve(line.posControl, absDist, 1);
      }
    }
    if (!pose) {
      const d = Math.abs(p.x - noteX);
      return d <= halfWidth ? d : null;
    }
    // Project pointer into judge line's local horizontal axis
    const dx = p.x - pose.x * aspect;
    const dy = p.y - pose.y;
    const localX = dx * pose.cos + dy * pose.sin;
    const d = Math.abs(localX - noteX);
    return d <= halfWidth ? d : null;
  }

  /**
   * Zero-frame-delay manual Tap/Hold judgement invoked immediately inside DOM `pointerdown`.
   * Eliminates up to 16.6ms of rAF wait before playing hitsounds on touch tablets!
   */
  public judgeImmediatePointer(
    p: PointerState,
    time: number,
    aspect: number,
    config: PlayConfig,
    getLinePose: (lineIndex: number) => LineWorldPose | undefined,
    cb: JudgeCallbacks,
    capturedNoisePointers?: Set<number>,
  ): void {
    const chart = this.chart;
    if (!chart || config.autoplay || p.consumedPress) return;
    if (
      config.noiseEnabled &&
      config.noiseMechanic &&
      chart.noiseAreas.length > 0 &&
      (capturedNoisePointers?.has(p.id) || isPointBlockedByNoise(chart.noiseAreas, time, p.nx, p.ny, aspect))
    ) {
      return;
    }

    let bestNote: Note | null = null;
    let bestTier = 99;
    let bestNoteTime = Infinity;
    let bestLaneDist = Infinity;

    for (let i = this.activeCursor; i < this.realNotes.length; i++) {
      const n = this.realNotes[i];
      if (this.noteStatuses[n.id] !== JudgeStatus.NotJudged) continue;
      if (n.kind !== NoteKind.Tap && n.kind !== NoteKind.Hold) continue;
      const dt = time - n.time;
      if (dt < -JUDGE_BAD) break;
      if (dt > JUDGE_GOOD) continue;
      if (n.kind === NoteKind.Hold && dt < -JUDGE_GOOD) continue;

      const laneDist = this.pointerLaneDist(p, n, getLinePose(n.lineIndex), time, aspect);
      if (laneDist === null) continue;

      const tier = dt >= -JUDGE_GOOD ? 0 : 1;
      if (
        tier < bestTier ||
        (tier === bestTier &&
          (n.time < bestNoteTime - 0.001 ||
            (Math.abs(n.time - bestNoteTime) <= 0.001 && laneDist < bestLaneDist)))
      ) {
        bestTier = tier;
        bestNoteTime = n.time;
        bestLaneDist = laneDist;
        bestNote = n;
      }
    }

    if (bestNote) {
      p.consumedPress = true;
      this.applyTapOrHoldHead(bestNote, time - bestNote.time, time, aspect, getLinePose, cb);
    }
  }

  /**
   * Advance judgement for frame at exact song `time`.
   */
  public update(
    time: number,
    aspect: number,
    config: PlayConfig,
    input: InputManager,
    getLinePose: (lineIndex: number) => LineWorldPose | undefined,
    cb: JudgeCallbacks,
    capturedNoisePointers?: Set<number>,
  ): void {
    const chart = this.chart;
    if (!chart) return;

    const pointers = input.getActivePointers();
    const keyHeld = input.hasAnyKeyHeld;
    const framePerfNow = performance.now();
    let currentBpm = 120;
    const segs = chart.bpmSegments;
    if (segs && segs.length > 0) {
      let lo = 0;
      let hi = segs.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (segs[mid].startTime <= time) lo = mid;
        else hi = mid - 1;
      }
      currentBpm = segs[lo].bpm;
    }
    const holdFxInterval = Math.max(0.06, Math.min(0.25, 30 / Math.max(30, currentBpm)));

    // Advance monotonic active cursor past all finalized notes (O(1) amortized!)
    while (this.activeCursor < this.realNotes.length) {
      const st0 = this.noteStatuses[this.realNotes[this.activeCursor].id];
      if (st0 === JudgeStatus.NotJudged || st0 === JudgeStatus.Holding) break;
      this.activeCursor++;
    }
    const startCursor = this.activeCursor;

    // 1. Autoplay fast path (150ms WebAudio sample-accurate lookahead so even 100ms Android outputLatency has 0ms lag!)
    if (config.autoplay) {
      const lookahead = 0.15;
      for (let i = startCursor; i < this.realNotes.length; i++) {
        const note = this.realNotes[i];
        if (note.time > time + lookahead) break; // sorted by note.time ascending!
        const st = this.noteStatuses[note.id];
        if (st === JudgeStatus.Perfect) continue;

        // Pre-schedule hitsound cleanly on WebAudio BGM sample timeline before visual hit frame arrives
        if (st === JudgeStatus.NotJudged && this.noteSfxScheduled[note.id] === 0 && cb.onScheduleSfx) {
          this.noteSfxScheduled[note.id] = 1;
          cb.onScheduleSfx(note);
        }

        if (note.time > time) continue;

        if (note.kind === NoteKind.Hold) {
          if (st === JudgeStatus.NotJudged && time >= note.time) {
            this.noteStatuses[note.id] = JudgeStatus.Holding;
            this.holdHeadPerfect[note.id] = 1;
            this.holdLastFxTime[note.id] = time;
            const pos = this.noteWorldPos(note, getLinePose(note.lineIndex), aspect);
            cb.onHit?.(note, true, pos.x, pos.y, pos.rot, this.noteSfxScheduled[note.id] === 1);
          } else if (st === JudgeStatus.Holding) {
            if (time - this.holdLastFxTime[note.id] >= holdFxInterval) {
              this.holdLastFxTime[note.id] = time;
              const pos = this.noteWorldPos(note, getLinePose(note.lineIndex), aspect);
              cb.onHoldTick?.(note, pos.x, pos.y, pos.rot);
            }
            if (time >= note.endTime) {
              this.noteStatuses[note.id] = JudgeStatus.Perfect;
              this.recordJudge(JudgeStatus.Perfect, 0);
            }
          }
        } else if (st === JudgeStatus.NotJudged && time >= note.time) {
          this.noteStatuses[note.id] = JudgeStatus.Perfect;
          this.recordJudge(JudgeStatus.Perfect, 0);
          const pos = this.noteWorldPos(note, getLinePose(note.lineIndex), aspect);
          cb.onHit?.(note, true, pos.x, pos.y, pos.rot, this.noteSfxScheduled[note.id] === 1);
        }
      }
      input.endFrame();
      return;
    }

    // Filter out pointers blocked by or captured by active Noise Areas (PhiraiAd mechanic)
    const validPointers: PointerState[] = [];
    for (let i = 0; i < pointers.length; i++) {
      const p = pointers[i];
      if (
        config.noiseEnabled &&
        config.noiseMechanic &&
        chart.noiseAreas.length > 0 &&
        (capturedNoisePointers?.has(p.id) || isPointBlockedByNoise(chart.noiseAreas, time, p.nx, p.ny, aspect))
      ) {
        continue;
      }
      validPointers.push(p);
    }

    // 2. Process Tap & Hold head presses from pointer-downs (Phira priority: Good/Perfect > Bad, earlier > later)
    for (let pi = 0; pi < validPointers.length; pi++) {
      const p = validPointers[pi];
      if (!p.justPressed || p.consumedPress) continue;

      const ageSec = Math.max(0, Math.min(0.08, (framePerfNow - p.pressPerfTime) / 1000));
      const pressTime = time - ageSec;

      let bestNote: Note | null = null;
      let bestTier = 99; // 0 = Perfect/Good, 1 = early Bad
      let bestNoteTime = Infinity;
      let bestLaneDist = Infinity;

      for (let i = startCursor; i < this.realNotes.length; i++) {
        const n = this.realNotes[i];
        if (this.noteStatuses[n.id] !== JudgeStatus.NotJudged) continue;
        if (n.kind !== NoteKind.Tap && n.kind !== NoteKind.Hold) continue;
        const dt = pressTime - n.time;
        if (dt < -JUDGE_BAD) break; // sorted by time
        // Phira rule: late presses (> +160ms) never trigger Bad; Hold has no Bad window
        if (dt > JUDGE_GOOD) continue;
        if (n.kind === NoteKind.Hold && dt < -JUDGE_GOOD) continue;

        const laneDist = this.pointerLaneDist(p, n, getLinePose(n.lineIndex), pressTime, aspect);
        if (laneDist === null) continue;

        const tier = dt >= -JUDGE_GOOD ? 0 : 1;
        if (
          tier < bestTier ||
          (tier === bestTier &&
            (n.time < bestNoteTime - 0.001 ||
              (Math.abs(n.time - bestNoteTime) <= 0.001 && laneDist < bestLaneDist)))
        ) {
          bestTier = tier;
          bestNoteTime = n.time;
          bestLaneDist = laneDist;
          bestNote = n;
        }
      }

      if (bestNote) {
        p.consumedPress = true;
        this.applyTapOrHoldHead(bestNote, pressTime - bestNote.time, pressTime, aspect, getLinePose, cb);
      }
    }

    // 3. Process Phira-style Keyboard Play presses (high-precision timestamp + Good/Perfect > Bad priority)
    let keyPerfTime: number | null;
    while ((keyPerfTime = input.consumeKeyboardPress()) !== null) {
      const ageSec = Math.max(0, Math.min(0.08, (framePerfNow - keyPerfTime) / 1000));
      const pressTime = time - ageSec;

      let bestGood: Note | null = null;
      let bestBad: Note | null = null;
      for (let i = startCursor; i < this.realNotes.length; i++) {
        const n = this.realNotes[i];
        if (this.noteStatuses[n.id] !== JudgeStatus.NotJudged) continue;
        if (n.kind !== NoteKind.Tap && n.kind !== NoteKind.Hold) continue;
        const dt = pressTime - n.time;
        if (dt < -JUDGE_BAD) break;
        if (dt > JUDGE_GOOD) continue;
        if (dt >= -JUDGE_GOOD) {
          bestGood = n;
          break;
        }
        if (n.kind === NoteKind.Tap && !bestBad) {
          bestBad = n;
        }
      }
      const chosen = bestGood ?? bestBad;
      if (chosen) {
        this.applyTapOrHoldHead(chosen, pressTime - chosen.time, pressTime, aspect, getLinePose, cb);
      }
    }

    // 4. Process Drag, Flick (with Phira Pre-judge), active Holds, and Miss timeouts
    for (let i = startCursor; i < this.realNotes.length; i++) {
      const n = this.realNotes[i];
      const st = this.noteStatuses[n.id];

      if (st === JudgeStatus.Holding) {
        // Check if held by any valid pointer on lane OR any held key in keyboard mode
        const pose = getLinePose(n.lineIndex);
        let kept = keyHeld;
        if (!kept) {
          for (let pi = 0; pi < validPointers.length; pi++) {
            if (this.pointerLaneDist(validPointers[pi], n, pose, time, aspect) !== null) {
              kept = true;
              break;
            }
          }
        }

        if (time >= n.endTime) {
          // Hold reached actual endTime -> complete cleanly so short Holds stay visible until endTime!
          const finalSt = this.holdHeadPerfect[n.id] ? JudgeStatus.Perfect : JudgeStatus.Good;
          this.noteStatuses[n.id] = finalSt;
          this.recordJudge(finalSt);
        } else if (!kept && time < n.endTime - HOLD_UP_TOLERANCE) {
          // Released BEFORE the 200ms up-tolerance grace window -> Miss
          this.noteStatuses[n.id] = JudgeStatus.Miss;
          this.recordJudge(JudgeStatus.Miss);
        } else if (time - this.holdLastFxTime[n.id] >= holdFxInterval) {
          this.holdLastFxTime[n.id] = time;
          const pos = this.noteWorldPos(n, pose, aspect);
          cb.onHoldTick?.(n, pos.x, pos.y, pos.rot);
        }
        continue;
      }

      if (st !== JudgeStatus.NotJudged) continue;

      const dt = time - n.time;
      if (dt < -JUDGE_GOOD) break;

      // Settle pre-judged Drag / Flick right at note.time (Phira Pre-judge)
      if (this.notePreJudged[n.id] === 1 && time >= n.time) {
        this.noteStatuses[n.id] = JudgeStatus.Perfect;
        this.recordJudge(JudgeStatus.Perfect, 0);
        const pos = this.noteWorldPos(n, getLinePose(n.lineIndex), aspect);
        cb.onHit?.(n, true, pos.x, pos.y, pos.rot, this.noteSfxScheduled[n.id] === 1);
        continue;
      }

      if (dt > JUDGE_GOOD) {
        // Missed!
        this.noteStatuses[n.id] = JudgeStatus.Miss;
        this.recordJudge(JudgeStatus.Miss);
        continue;
      }

      // Drag: Phira Pre-judge in [-160ms, +160ms]; pre-schedule hitsound on exact BGM beat sample!
      if (n.kind === NoteKind.Drag && this.notePreJudged[n.id] === 0) {
        const pose = getLinePose(n.lineIndex);
        let hit = keyHeld;
        if (!hit) {
          for (let pi = 0; pi < validPointers.length; pi++) {
            if (this.pointerLaneDist(validPointers[pi], n, pose, time, aspect) !== null) {
              hit = true;
              break;
            }
          }
        }
        if (hit) {
          this.notePreJudged[n.id] = 1;
          if (time >= n.time) {
            this.noteStatuses[n.id] = JudgeStatus.Perfect;
            this.recordJudge(JudgeStatus.Perfect, 0);
            const pos = this.noteWorldPos(n, pose, aspect);
            cb.onHit?.(n, true, pos.x, pos.y, pos.rot);
          } else if (this.noteSfxScheduled[n.id] === 0 && cb.onScheduleSfx) {
            this.noteSfxScheduled[n.id] = 1;
            cb.onScheduleSfx(n);
          }
        }
      }

      // Flick: Phira Pre-judge in [-160ms, +160ms] with continuous direction-reversal reset & pre-scheduled hitsound
      if (n.kind === NoteKind.Flick && this.notePreJudged[n.id] === 0) {
        const pose = getLinePose(n.lineIndex);
        let hit = keyHeld;
        if (!hit) {
          for (let pi = 0; pi < validPointers.length; pi++) {
            const p = validPointers[pi];
            if (
              !p.justPressed &&
              !p.flickUsed &&
              p.speed >= FLICK_SPEED_THRESHOLD &&
              this.pointerLaneDist(p, n, pose, time, aspect) !== null
            ) {
              p.flickUsed = true;
              p.flickDirX = p.dirX;
              p.flickDirY = p.dirY;
              hit = true;
              break;
            }
          }
        }
        if (hit) {
          this.notePreJudged[n.id] = 1;
          if (time >= n.time) {
            this.noteStatuses[n.id] = JudgeStatus.Perfect;
            this.recordJudge(JudgeStatus.Perfect, 0);
            const pos = this.noteWorldPos(n, pose, aspect);
            cb.onHit?.(n, true, pos.x, pos.y, pos.rot);
          } else if (this.noteSfxScheduled[n.id] === 0 && cb.onScheduleSfx) {
            this.noteSfxScheduled[n.id] = 1;
            cb.onScheduleSfx(n);
          }
        }
      }
    }

    input.endFrame();
  }

  private applyTapOrHoldHead(
    note: Note,
    dt: number,
    time: number,
    aspect: number,
    getLinePose: (lineIndex: number) => LineWorldPose | undefined,
    cb: JudgeCallbacks,
  ): void {
    const absDt = Math.abs(dt);
    const pose = getLinePose(note.lineIndex);
    const pos = this.noteWorldPos(note, pose, aspect);

    if (note.kind === NoteKind.Tap) {
      if (absDt <= JUDGE_PERFECT) {
        this.noteStatuses[note.id] = JudgeStatus.Perfect;
        this.recordJudge(JudgeStatus.Perfect, dt);
        cb.onHit?.(note, true, pos.x, pos.y, pos.rot);
      } else if (absDt <= JUDGE_GOOD) {
        this.noteStatuses[note.id] = JudgeStatus.Good;
        this.recordJudge(JudgeStatus.Good, dt);
        cb.onHit?.(note, false, pos.x, pos.y, pos.rot);
      } else if (dt < -JUDGE_GOOD && dt >= -JUDGE_BAD) {
        // Phira rule: Tap Bad only happens on early presses (-180ms..-160ms)
        this.noteStatuses[note.id] = JudgeStatus.Bad;
        this.recordJudge(JudgeStatus.Bad, dt);
        const badPos = this.noteCurrentWorldPos(note, pose, time, aspect);
        cb.onBad?.(note, badPos.x, badPos.y, badPos.rot);
      }
    } else if (note.kind === NoteKind.Hold) {
      if (absDt <= JUDGE_GOOD) {
        const isPerf = absDt <= JUDGE_PERFECT;
        this.noteStatuses[note.id] = JudgeStatus.Holding;
        this.holdHeadPerfect[note.id] = isPerf ? 1 : 0;
        this.holdLastFxTime[note.id] = time;
        this.offsetsMs.push(dt * 1000);
        if (!isPerf) {
          if (dt < 0) this.early++;
          else this.late++;
        }
        cb.onHit?.(note, isPerf, pos.x, pos.y, pos.rot);
      }
    }
  }
}
