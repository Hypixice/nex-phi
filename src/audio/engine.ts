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

  private sfxBuffers = new Map<string, AudioBuffer>();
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
  /** Smooth monotonic clock filter for `audioStable` mode. */
  private lastReportedTime = 0;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctor({ latencyHint: this.audioStable ? 'playback' : 'interactive' });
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
    const ctx = this.ensureContext();
    const copy = bytes.slice(0);
    this.musicBuffer = await ctx.decodeAudioData(copy);
    return this.musicBuffer.duration;
  }

  public clearMusic(): void {
    this.stop();
    this.musicBuffer = null;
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
    return this.musicBuffer ? this.musicBuffer.duration : 0;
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
        const delay = -fromSec / this.playbackRate;
        this.startCtxTime = now;
        src.start(now + delay, 0);
      } else if (fromSec < this.musicBuffer.duration) {
        this.startCtxTime = now;
        src.start(now, fromSec);
      } else {
        this.startCtxTime = now;
      }
      this.musicSource = src;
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
    if (this.playing) {
      this.play(sec);
    }
  }

  public stop(): void {
    this.stopSource();
    this.playing = false;
    this.pausedTime = 0;
    this.lastReportedTime = 0;
  }

  private stopSource(): void {
    if (this.musicSource) {
      try {
        this.musicSource.stop();
        this.musicSource.disconnect();
      } catch {
        // Ignore already-stopped source
      }
      this.musicSource = null;
    }
  }

  /**
   * Returns current song time in seconds (float64).
   */
  public getCurrentTime(): number {
    if (!this.playing) return this.pausedTime;

    if (this.musicBuffer && this.ctx) {
      let latency = 0;
      if (this.audioStable) {
        const base = typeof this.ctx.baseLatency === 'number' ? this.ctx.baseLatency : 0;
        const out = typeof (this.ctx as AudioContext & { outputLatency?: number }).outputLatency === 'number'
          ? (this.ctx as AudioContext & { outputLatency?: number }).outputLatency!
          : 0;
        latency = Math.min(0.12, base + out);
      }
      const elapsed = Math.max(0, this.ctx.currentTime - this.startCtxTime - latency);
      const t = this.offsetAtStart + elapsed * this.playbackRate;
      if (this.audioStable && t < this.lastReportedTime && this.lastReportedTime - t < 0.05) {
        return this.lastReportedTime;
      }
      this.lastReportedTime = t;
      return t;
    }

    const elapsed = (performance.now() - this.virtualStartMs) / 1000;
    return this.offsetAtStart + elapsed * this.playbackRate;
  }

  /** Play a hitsound with minimal latency. */
  public playHitSound(kind: NoteKind, customKey?: string): void {
    if (this.soundVolume <= 0.001) return;
    const ctx = this.ctx;
    if (!ctx || !this.sfxGain || ctx.state !== 'running') return;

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
    if (!buf) return;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.sfxGain);
    src.start(0);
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
