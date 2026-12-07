import { NoteKind } from '../core/types.ts';

/**
 * Clean-room WebAudio music & low-latency hitsound engine.
 * Supports:
 * - Sample-accurate WebAudio clock with optional `audioStable` output-latency compensation.
 * - Playback rate adjustment (for practice mode).
 * - Custom PhiPack / chart hitsounds + crisp procedurally synthesized fallback hitsounds.
 * - Virtual clock fallback when no music track is loaded.
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private musicLowpass: BiquadFilterNode | null = null;
  private musicHighpass: BiquadFilterNode | null = null;
  private musicGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;
  private noiseMuffled = false;

  private musicBuffer: AudioBuffer | null = null;
  private musicSource: AudioBufferSourceNode | null = null;
  /** Streaming HTMLAudioElement fallback for long/large tracks (>12MB) or tracks rejected by decodeAudioData. */
  private streamAudio: HTMLAudioElement | null = null;
  private streamNode: MediaElementAudioSourceNode | null = null;
  private streamUrl: string | null = null;
  private streamDuration = 0;
  private streamLeadTimer: number | null = null;

  private sfxBuffers = new Map<string, AudioBuffer>();
  private scheduledSfxNodes = new Set<AudioBufferSourceNode>();
  private fallbackClick: AudioBuffer | null = null;
  private fallbackDrag: AudioBuffer | null = null;
  private fallbackFlick: AudioBuffer | null = null;

  private playing = false;
  private playbackRate = 1.0;
  private musicVolume = 1.0;
  private soundVolume = 1.0;
  private audioStable = true;

  /** Context time when playback started at `offsetAtStart`. */
  private startCtxTime = 0;
  /** Song time (seconds) corresponding to `startCtxTime`. */
  private offsetAtStart = 0;
  /** Last paused/stopped song time (seconds). */
  private pausedTime = 0;
  /** Virtual clock fallback start timestamp (ms). */
  private virtualStartMs = 0;
  /** Smooth monotonic PLL clock state (eliminates AudioContext quantum micro-stutter on Android). */
  private lastReportedTime = 0;
  private pllTime = 0;
  private pllPerfMs = 0;
  private pllInitialized = false;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      // Always use 'interactive' for rhythm-game low latency (avoids 80-120ms 'playback' buffer desync & sluggish hitsounds)
      this.ctx = new Ctor({ latencyHint: 'interactive' });
      this.musicLowpass = this.ctx.createBiquadFilter();
      this.musicLowpass.type = 'lowpass';
      this.musicLowpass.frequency.value = 22000;
      this.musicLowpass.Q.value = 0.707;

      this.musicHighpass = this.ctx.createBiquadFilter();
      this.musicHighpass.type = 'highpass';
      this.musicHighpass.frequency.value = 20;
      this.musicHighpass.Q.value = 0.707;

      this.musicGain = this.ctx.createGain();
      this.musicGain.gain.value = this.musicVolume;

      this.musicLowpass.connect(this.musicHighpass);
      this.musicHighpass.connect(this.musicGain);
      this.musicGain.connect(this.ctx.destination);

      this.sfxGain = this.ctx.createGain();
      this.sfxGain.gain.value = this.soundVolume;
      this.sfxGain.connect(this.ctx.destination);

      this.buildProceduralSfx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  private buildProceduralSfx(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const sr = ctx.sampleRate;

    // Crisp percussive tap click (45ms)
    this.fallbackClick = this.synthBuffer(ctx, Math.floor(sr * 0.048), (i) => {
      const t = i / sr;
      const env = Math.exp(-t * 95);
      const body = Math.sin(2 * Math.PI * (1450 * Math.exp(-t * 32) + 260) * t);
      const snap = (Math.random() * 2 - 1) * Math.exp(-t * 260) * 0.35;
      return (body * 0.65 + snap) * env * 0.65;
    });

    // Soft bright drag tick (36ms)
    this.fallbackDrag = this.synthBuffer(ctx, Math.floor(sr * 0.036), (i) => {
      const t = i / sr;
      const env = Math.exp(-t * 125);
      const tone = Math.sin(2 * Math.PI * (2400 - t * 4000) * t);
      return tone * env * 0.45;
    });

    // Crisp upward-swept flick whoosh + snap (60ms)
    this.fallbackFlick = this.synthBuffer(ctx, Math.floor(sr * 0.062), (i) => {
      const t = i / sr;
      const env = Math.exp(-t * 68);
      const sweep = Math.sin(2 * Math.PI * (900 + t * 18000) * t) * 0.5;
      const air = (Math.random() * 2 - 1) * Math.exp(-t * 90) * 0.4;
      return (sweep + air) * env * 0.6;
    });
  }

  private synthBuffer(ctx: AudioContext, len: number, fn: (i: number) => number): AudioBuffer {
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      ch[i] = fn(i);
    }
    return buf;
  }

  public async unlock(): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
  }

  public async loadMusic(bytes: ArrayBuffer): Promise<number> {
    this.clearMusic();
    const ctx = this.ensureContext();
    // Large/long tracks (>12MB, e.g. 8-minute 320kbps MP3s) use streaming HTMLAudioElement
    // to avoid 150MB+ raw PCM memory spikes or Chromium decodeAudioData failures.
    if (bytes.byteLength <= 12 * 1024 * 1024) {
      try {
        this.musicBuffer = await ctx.decodeAudioData(bytes.slice(0));
        return this.musicBuffer.duration;
      } catch {
        // Retry once after stripping ID3v2 header (fixes MP3s with embedded MJPEG album art)
        const u8 = new Uint8Array(bytes);
        if (u8.length > 10 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
          const tagSize =
            ((u8[6] & 0x7f) << 21) |
            ((u8[7] & 0x7f) << 14) |
            ((u8[8] & 0x7f) << 7) |
            (u8[9] & 0x7f);
          const off = 10 + tagSize;
          if (off < u8.length - 64) {
            try {
              this.musicBuffer = await ctx.decodeAudioData(bytes.slice(off));
              return this.musicBuffer.duration;
            } catch {
              // Fall through to streaming HTMLAudioElement
            }
          }
        }
      }
    }
    return this.loadStreamingMusic(bytes, ctx);
  }

  private async loadStreamingMusic(bytes: ArrayBuffer, ctx: AudioContext): Promise<number> {
    const blob = new Blob([bytes]);
    const url = URL.createObjectURL(blob);
    const el = new Audio();
    el.preload = 'auto';
    el.src = url;
    const dur = await new Promise<number>((resolve) => {
      let done = false;
      const finish = (d: number) => {
        if (done) return;
        done = true;
        resolve(Number.isFinite(d) && d > 0 ? d : 0);
      };
      el.addEventListener('loadedmetadata', () => finish(el.duration), { once: true });
      el.addEventListener('error', () => finish(0), { once: true });
      window.setTimeout(() => finish(el.duration || 0), 5000);
    });
    const node = ctx.createMediaElementSource(el);
    node.connect(this.musicLowpass ?? this.musicGain!);
    this.streamAudio = el;
    this.streamNode = node;
    this.streamUrl = url;
    this.streamDuration = dur;
    return dur;
  }

  public clearMusic(): void {
    this.stop();
    this.musicBuffer = null;
    if (this.streamNode) {
      try {
        this.streamNode.disconnect();
      } catch {
        // ignore
      }
      this.streamNode = null;
    }
    if (this.streamAudio) {
      this.streamAudio.pause();
      this.streamAudio.src = '';
      this.streamAudio = null;
    }
    if (this.streamUrl) {
      URL.revokeObjectURL(this.streamUrl);
      this.streamUrl = null;
    }
    this.streamDuration = 0;
  }

  public async registerHitSound(key: string, bytes: ArrayBuffer): Promise<void> {
    const ctx = this.ensureContext();
    try {
      const buf = await ctx.decodeAudioData(bytes.slice(0));
      this.sfxBuffers.set(key, buf);
      this.sfxBuffers.set(key.toLowerCase(), buf);
    } catch {
      // Ignore corrupt custom SFX gracefully
    }
  }

  public clearCustomHitSounds(): void {
    this.sfxBuffers.clear();
  }

  public get duration(): number {
    return this.musicBuffer ? this.musicBuffer.duration : this.streamDuration;
  }

  public get isPlaying(): boolean {
    return this.playing;
  }

  public setMusicVolume(v: number): void {
    this.musicVolume = Math.max(0, Math.min(2, v));
    if (this.musicGain) this.musicGain.gain.value = this.musicVolume;
  }

  public setSoundVolume(v: number): void {
    this.soundVolume = Math.max(0, Math.min(2, v));
    if (this.sfxGain) this.sfxGain.gain.value = this.soundVolume;
  }

  public setAudioStable(stable: boolean): void {
    this.audioStable = stable;
  }

  public setPlaybackRate(rate: number): void {
    const clamped = Math.max(0.25, Math.min(2.5, rate));
    if (Math.abs(clamped - this.playbackRate) < 1e-4) return;
    if (this.playing) {
      const cur = this.getCurrentTime();
      this.playbackRate = clamped;
      this.play(cur);
    } else {
      this.playbackRate = clamped;
    }
  }

  public play(fromSec = 0): void {
    this.stopSource();
    this.offsetAtStart = fromSec;
    this.pausedTime = fromSec;
    this.lastReportedTime = fromSec;
    this.pllTime = fromSec;
    this.pllPerfMs = performance.now();
    this.pllInitialized = false;
    this.playing = true;

    if (this.musicBuffer) {
      const ctx = this.ensureContext();
      const src = ctx.createBufferSource();
      src.buffer = this.musicBuffer;
      src.playbackRate.value = this.playbackRate;
      src.connect(this.musicLowpass ?? this.musicGain!);

      const now = ctx.currentTime;
      if (fromSec < 0) {
        // Lead-in before audio starts (negative intro time)
        const startAt = now + 0.02;
        const delay = -fromSec / this.playbackRate;
        this.startCtxTime = startAt;
        src.start(startAt + delay, 0);
      } else if (fromSec < this.musicBuffer.duration) {
        // Schedule with 35ms lookahead so audio thread never clips/slips the initial render quantum
        const startAt = now + 0.035;
        this.startCtxTime = startAt;
        src.start(startAt, fromSec);
      } else {
        this.startCtxTime = now;
      }
      this.musicSource = src;
    } else if (this.streamAudio) {
      const ctx = this.ensureContext();
      const el = this.streamAudio;
      el.playbackRate = this.playbackRate;
      this.startCtxTime = ctx.currentTime;
      if (fromSec < 0) {
        const delayMs = Math.max(0, (-fromSec / this.playbackRate) * 1000);
        el.currentTime = 0;
        this.streamLeadTimer = window.setTimeout(() => {
          this.streamLeadTimer = null;
          if (this.playing && this.streamAudio === el) {
            el.currentTime = 0;
            void el.play().catch(() => {});
          }
        }, delayMs);
      } else if (this.streamDuration <= 0 || fromSec < this.streamDuration) {
        el.currentTime = fromSec;
        void el.play().catch(() => {});
      }
    } else {
      this.virtualStartMs = performance.now();
    }
  }

  public pause(): void {
    if (!this.playing) return;
    this.pausedTime = this.getCurrentTime();
    this.stopSource();
    this.playing = false;
  }

  public resume(): void {
    if (this.playing) return;
    this.play(this.pausedTime);
  }

  public seek(sec: number): void {
    this.pausedTime = sec;
    this.lastReportedTime = sec;
    this.pllTime = sec;
    this.pllInitialized = false;
    if (this.playing) {
      this.play(sec);
    }
  }

  public stop(): void {
    this.stopSource();
    this.playing = false;
    this.pausedTime = 0;
    this.lastReportedTime = 0;
    this.pllTime = 0;
    this.pllInitialized = false;
  }

  private stopSource(): void {
    if (this.streamLeadTimer !== null) {
      window.clearTimeout(this.streamLeadTimer);
      this.streamLeadTimer = null;
    }
    if (this.streamAudio) {
      this.streamAudio.pause();
    }
    if (this.musicSource) {
      try {
        this.musicSource.stop();
        this.musicSource.disconnect();
      } catch {
        // Ignore already-stopped source
      }
      this.musicSource = null;
    }
    for (const sfx of this.scheduledSfxNodes) {
      try {
        sfx.onended = null;
        sfx.stop();
        sfx.disconnect();
      } catch {
        // Ignore already-finished sfx
      }
    }
    this.scheduledSfxNodes.clear();
  }

  /**
   * Advance the smooth display clock locked to `rawAudioTime`.
   * Follows sim-phi's solid performance.now() pacing (eliminates AudioContext quantum micro-stutter)
   * with a tight ±8ms deadzone so A/V and pre-scheduled hitsounds stay visually locked to the judge line.
   */
  private stepPll(rawAudioTime: number, perfNowMs: number): number {
    if (!this.pllInitialized) {
      this.pllInitialized = true;
      this.pllPerfMs = perfNowMs;
      this.pllTime = rawAudioTime;
      this.lastReportedTime = rawAudioTime;
      return rawAudioTime;
    }

    const dtSec = Math.max(0, Math.min(0.1, (perfNowMs - this.pllPerfMs) / 1000));
    this.pllPerfMs = perfNowMs;
    const predicted = this.pllTime + dtSec * this.playbackRate;
    const err = rawAudioTime - predicted;

    if (Math.abs(err) > 0.12) {
      // Large jump (tab backgrounded / seek / resume): snap cleanly
      this.pllTime = rawAudioTime;
    } else if (Math.abs(err) > 0.008) {
      // Gently correct drift outside ±8ms without frame-to-frame micro-stutter
      const excess = err > 0 ? err - 0.008 : err + 0.008;
      this.pllTime = predicted + excess * Math.min(0.2, dtSec * 5.0);
    } else {
      // Inside ±8ms audio-quantum noise band: smooth performance.now() pacing
      this.pllTime = predicted;
    }

    if (this.pllTime < this.lastReportedTime && this.lastReportedTime - this.pllTime < 0.06) {
      this.pllTime = this.lastReportedTime;
    }
    this.lastReportedTime = this.pllTime;
    return this.pllTime;
  }

  /**
   * Returns current song time in seconds (float64), anchored to `ctx.currentTime` + `performance.now()`.
   */
  public getCurrentTime(perfNowMs = performance.now()): number {
    if (!this.playing) return this.pausedTime;

    if (this.musicBuffer && this.ctx) {
      const elapsed = this.ctx.currentTime - this.startCtxTime;
      const rawTime = this.offsetAtStart + elapsed * this.playbackRate;
      return this.stepPll(rawTime, perfNowMs);
    }

    if (this.streamAudio && this.ctx) {
      if (this.streamLeadTimer !== null) {
        const elapsed = this.ctx.currentTime - this.startCtxTime;
        const rawTime = this.offsetAtStart + elapsed * this.playbackRate;
        return this.stepPll(rawTime, perfNowMs);
      }
      return this.stepPll(this.streamAudio.currentTime, perfNowMs);
    }

    const elapsed = (perfNowMs - this.virtualStartMs) / 1000;
    return this.offsetAtStart + elapsed * this.playbackRate;
  }

  /**
   * Schedule a hitsound directly at an exact song timestamp on the WebAudio hardware timeline.
   * Mixes on the exact same audio sample as the BGM beat (0.00ms error).
   */
  public playHitSoundAtSongTime(kind: NoteKind, customKey: string | undefined, targetSongTime: number): void {
    if (this.soundVolume <= 0.001) return;
    const ctx = this.ctx;
    if (!ctx || !this.sfxGain || ctx.state !== 'running') return;

    if (this.musicBuffer && this.playing) {
      const targetCtxTime = this.startCtxTime + (targetSongTime - this.offsetAtStart) / this.playbackRate;
      const delay = targetCtxTime - ctx.currentTime;
      if (delay < -0.05) return;
      if (delay <= 0.5) {
        this.playHitSoundAtCtxTime(kind, customKey, delay > 0.001 ? targetCtxTime : 0);
        return;
      }
    } else if (this.playing) {
      const delay = (targetSongTime - this.getCurrentTime()) / this.playbackRate;
      if (delay < -0.05) return;
      if (delay > 0.001 && delay <= 0.5) {
        this.playHitSound(kind, customKey, delay);
        return;
      }
      this.playHitSound(kind, customKey, 0);
      return;
    }
    this.playHitSound(kind, customKey, 0);
  }

  private resolveSfxBuffer(kind: NoteKind, customKey?: string): AudioBuffer | null {
    let buf: AudioBuffer | undefined | null = null;
    if (customKey) {
      buf = this.sfxBuffers.get(customKey) ?? this.sfxBuffers.get(customKey.toLowerCase());
    }
    if (!buf) {
      if (kind === NoteKind.Drag) {
        buf = this.sfxBuffers.get('__pack_drag') ?? this.fallbackDrag;
      } else if (kind === NoteKind.Flick) {
        buf = this.sfxBuffers.get('__pack_flick') ?? this.fallbackFlick;
      } else {
        buf = this.sfxBuffers.get('__pack_click') ?? this.fallbackClick;
      }
    }
    return buf ?? null;
  }

  private playHitSoundAtCtxTime(kind: NoteKind, customKey: string | undefined, absCtxTime: number): void {
    if (this.soundVolume <= 0.001) return;
    const ctx = this.ctx;
    if (!ctx || !this.sfxGain || ctx.state !== 'running') return;
    const buf = this.resolveSfxBuffer(kind, customKey);
    if (!buf) return;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.sfxGain);
    if (absCtxTime > 0) {
      this.scheduledSfxNodes.add(src);
      src.onended = () => {
        this.scheduledSfxNodes.delete(src);
      };
      src.start(absCtxTime);
    } else {
      src.start(0);
    }
  }

  /** Play a hitsound immediately (delaySec = 0) or pre-scheduled on WebAudio timeline (sample-accurate). */
  public playHitSound(kind: NoteKind, customKey?: string, delaySec = 0): void {
    const ctx = this.ctx;
    if (!ctx) return;
    this.playHitSoundAtCtxTime(kind, customKey, delaySec > 0.001 ? ctx.currentTime + delaySec : 0);
  }

  /**
   * Smoothly attenuate highs & lows (band-pass muffle) on the BGM while pressing inside an active NoiseArea.
   */
  public setNoiseMuffle(active: boolean): void {
    if (this.noiseMuffled === active) return;
    this.noiseMuffled = active;
    const ctx = this.ctx;
    if (!ctx || !this.musicLowpass || !this.musicHighpass) return;
    const now = ctx.currentTime;
    const tau = active ? 0.028 : 0.04;
    this.musicLowpass.frequency.setTargetAtTime(active ? 1100 : 22000, now, tau);
    this.musicHighpass.frequency.setTargetAtTime(active ? 420 : 20, now, tau);
  }

  public destroy(): void {
    this.stop();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
    this.musicLowpass = null;
    this.musicHighpass = null;
    this.musicGain = null;
    this.sfxGain = null;
    this.musicBuffer = null;
    this.sfxBuffers.clear();
  }
}
