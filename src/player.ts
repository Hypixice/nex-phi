import { AudioEngine } from './audio/engine.ts';
import {
  createDefaultPlayConfig,
  type Chart,
  type FlipMode,
  type LoadedArchive,
  type LoadLogEvent,
  type PlayConfig,
  type PlayerState,
  type PlayResult,
  type PracticeState,
} from './core/types.ts';
import { InputManager } from './judge/input.ts';
import { JudgeEngine } from './judge/judge.ts';
import { loadChartArchive } from './parsers/archive.ts';
import { HudOverlay } from './render/hud.ts';
import { isPointBlockedByNoise } from './render/noise.ts';
import { ChartRenderer } from './render/renderer.ts';
import { createProceduralDefaultPack, loadPhiPack, type ResourcePackAssets } from './resource/pack.ts';

export interface PlayerListeners {
  onState?: (state: PlayerState) => void;
  onPaused?: (paused: boolean) => void;
  onProgress?: (data: {
    progress: number;
    time: number;
    duration: number;
    score: number;
    combo: number;
    accuracy: number;
  }) => void;
  onEnded?: (result: PlayResult) => void;
  onError?: (err: string) => void;
  onLoadLog?: (ev: LoadLogEvent) => void;
}

/**
 * Top-level orchestrator for phiplay-core.
 * Manages WebGL2 ChartRenderer, Canvas2D HudOverlay, WebAudio AudioEngine,
 * InputManager, JudgeEngine, Practice Mode, and frame loop.
 */
export class PhiPlayer {
  private readonly container: HTMLElement;
  private readonly glCanvas: HTMLCanvasElement;
  private readonly hudCanvas: HTMLCanvasElement;

  public readonly audio: AudioEngine;
  public readonly renderer: ChartRenderer;
  public readonly hud: HudOverlay;
  public readonly input: InputManager;
  public readonly judge: JudgeEngine;

  public config: PlayConfig = createDefaultPlayConfig();
  public state: PlayerState = 'uncreated';
  public practice: PracticeState = { active: false, startTime: 0, endTime: 0, speed: 1 };

  private chart: Chart | null = null;
  private archive: LoadedArchive | null = null;
  private pack: ResourcePackAssets;
  private listeners: PlayerListeners;

  private rafId = 0;
  private lastProgressEmitMs = 0;
  private totalDuration = 0;
  private pauseArmedUntilMs = 0;
  /** Pointer IDs that pressed down inside an active NoiseArea (PhiraiAd capture: stay glowing when dragged out until release). */
  private capturedNoisePointers = new Set<number>();
  private resizeObserver: ResizeObserver;

  constructor(container: HTMLElement, listeners: PlayerListeners = {}) {
    this.container = container;
    this.listeners = listeners;

    this.glCanvas = document.createElement('canvas');
    this.glCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;';
    this.hudCanvas = document.createElement('canvas');
    this.hudCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none;';

    container.style.position = container.style.position || 'relative';
    container.appendChild(this.glCanvas);
    container.appendChild(this.hudCanvas);

    const urlParams = new URLSearchParams(window.location.search);
    const isCoarsePointer =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;
    const aaQuery = urlParams.get('aa');
    // Default MSAA off on touch/mobile tablets (massive fill-rate savings on Mali/Adreno TBDR GPUs)
    const antialias = aaQuery === '0' ? false : aaQuery === '1' ? !isCoarsePointer : !isCoarsePointer;
    this.pack = createProceduralDefaultPack();
    this.audio = new AudioEngine();
    this.renderer = new ChartRenderer(this.glCanvas, this.pack, antialias);
    this.hud = new HudOverlay(this.hudCanvas);
    this.judge = new JudgeEngine();
    this.input = new InputManager(this.glCanvas, {
      onPauseTap: (cx, cy) => {
        if (this.state === 'playing' && this.hud.isPauseButtonHit(cx, cy)) {
          const now = performance.now();
          // Phire-style double-click pause (500ms confirmation window)
          if (now <= this.pauseArmedUntilMs) {
            this.pauseArmedUntilMs = 0;
            this.pause();
          } else {
            this.pauseArmedUntilMs = now + 500;
          }
          return true;
        }
        return false;
      },
      onAnyInteraction: () => {
        void this.audio.unlock();
      },
      onImmediatePointerDown: (ptr) => {
        if (this.state !== 'playing' || !this.chart || this.config.autoplay) return;
        const now = performance.now();
        const t = this.getChartTime(now);
        const aspect = this.glCanvas.width / Math.max(1, this.glCanvas.height);
        this.renderer.prepareLinePoses(this.chart, t, aspect);
        this.judge.judgeImmediatePointer(
          ptr,
          t,
          aspect,
          this.config,
          (li) => this.renderer.getLineWorldPose(li),
          {
            onHit: (note, perfect, wx, wy, rot) => {
              this.audio.playHitSound(note.kind, note.hitsound);
              if (this.config.hitFxEnabled) {
                this.renderer.spawnHitFx(wx, wy, rot, t, perfect, note.tintHitEffects);
              }
            },
            onBad: (note, wx, wy, rot) => {
              this.renderer.spawnBadEffect(wx, wy, rot, t, note.size, note.highlight);
            },
          },
          this.capturedNoisePointers,
        );
      },
    });

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
  }

  private setState(next: PlayerState): void {
    this.state = next;
    this.listeners.onState?.(next);
  }

  public resize(): void {
    const rect = this.container.getBoundingClientRect();
    const isCoarsePointer =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;
    let baseDpr = Math.min(window.devicePixelRatio || 1, 2);
    if (this.renderer.batcher.isSoftwareRenderer) {
      // Automatically cap software WebGL2 (SwiftShader/llvmpipe) to keep frames playable
      baseDpr = Math.min(baseDpr, 0.75);
    }
    const dpr = baseDpr * this.config.renderScale;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    // Cap Canvas2D HUD backing resolution on tablets so score/combo redraws never stall GPU compositing
    const hudMaxW = isCoarsePointer || this.config.renderScale < 0.9 ? 960 : 1920;
    const hudScale = Math.min(
      this.config.renderScale < 0.9 || isCoarsePointer || this.renderer.batcher.isSoftwareRenderer ? 1 : baseDpr,
      hudMaxW / Math.max(1, rect.width),
    );
    const hw = Math.max(1, Math.round(rect.width * hudScale));
    const hh = Math.max(1, Math.round(rect.height * hudScale));
    if (this.glCanvas.width !== w || this.glCanvas.height !== h) {
      this.glCanvas.width = w;
      this.glCanvas.height = h;
    }
    if (this.hudCanvas.width !== hw || this.hudCanvas.height !== hh) {
      this.hudCanvas.width = hw;
      this.hudCanvas.height = hh;
      this.hud.invalidate();
    }
    this.input.setAspect(w / h);
    if (this.chart && this.state !== 'playing') {
      this.renderFrame(this.getChartTime());
    }
  }

  public async setResourcePack(bytes: ArrayBuffer | null): Promise<void> {
    this.pack = bytes ? await loadPhiPack(bytes) : createProceduralDefaultPack();
    this.renderer.setResourcePack(this.pack);
    if (this.pack.sfxClick) await this.audio.registerHitSound('__pack_click', this.pack.sfxClick);
    if (this.pack.sfxDrag) await this.audio.registerHitSound('__pack_drag', this.pack.sfxDrag);
    if (this.pack.sfxFlick) await this.audio.registerHitSound('__pack_flick', this.pack.sfxFlick);
  }

  public async loadArchiveBytes(
    bytes: ArrayBuffer | Uint8Array | Blob,
    overrideMeta?: { name?: string; diff?: string },
  ): Promise<Chart> {
    this.stopLoop();
    this.audio.stop();

    const loaded = await loadChartArchive(bytes, (ev) => this.listeners.onLoadLog?.(ev));
    // Preserve chart's own name and full level (e.g. "IN Lv.15"); only apply fallback overrides if missing
    if (overrideMeta?.name && (!loaded.chart.meta.name || loaded.chart.meta.name === 'Untitled')) {
      loaded.chart.meta.name = overrideMeta.name.replace(/\.(pez|zip|json|pec)$/i, '');
    }
    if (overrideMeta?.diff) {
      const curLv = loaded.chart.meta.level?.trim() ?? '';
      if (!curLv) {
        loaded.chart.meta.level = overrideMeta.diff;
      } else if (/Lv\./i.test(overrideMeta.diff)) {
        loaded.chart.meta.level = overrideMeta.diff;
      }
    }

    this.archive = loaded;
    this.chart = loaded.chart;
    this.practice = { active: false, startTime: 0, endTime: 0, speed: 1 };

    // Load music
    let musicDur = 0;
    if (loaded.audioBytes) {
      this.listeners.onLoadLog?.({ stage: 'audio', detail: `Decoding ${loaded.audioName ?? 'music'}...` });
      musicDur = await this.audio.loadMusic(loaded.audioBytes);
    } else {
      this.audio.clearMusic();
    }

    // Load custom hitsounds
    this.audio.clearCustomHitSounds();
    if (this.pack.sfxClick) await this.audio.registerHitSound('__pack_click', this.pack.sfxClick);
    if (this.pack.sfxDrag) await this.audio.registerHitSound('__pack_drag', this.pack.sfxDrag);
    if (this.pack.sfxFlick) await this.audio.registerHitSound('__pack_flick', this.pack.sfxFlick);
    for (const [k, buf] of loaded.hitsounds.entries()) {
      await this.audio.registerHitSound(k, buf);
    }

    // Load background & chart textures/shaders/videos
    this.listeners.onLoadLog?.({ stage: 'gpu', detail: 'Uploading textures & shaders...' });
    await this.renderer.setBackgroundBlob(loaded.backgroundBlob ?? null, this.config.backgroundBlur);
    await this.renderer.loadChartAssets(loaded.chart, loaded.images, loaded.shaders, loaded.videos);

    // Load custom font if bundled
    if (loaded.fontBlob) {
      try {
        const url = URL.createObjectURL(loaded.fontBlob);
        await this.setFontUrl(url);
      } catch {
        // Ignore font load errors
      }
    }

    this.totalDuration = Math.max(musicDur, loaded.chart.duration + 1.5, 1);
    this.practice.endTime = this.totalDuration;
    this.judge.reset(loaded.chart);
    this.setState('ready');
    this.renderFrame(-1.0);
    this.listeners.onLoadLog?.({ stage: 'ready', detail: 'Ready to play.' });
    return loaded.chart;
  }

  public async loadArchiveUrl(url: string, overrideMeta?: { name?: string; diff?: string }): Promise<Chart> {
    this.listeners.onLoadLog?.({ stage: 'fetch', detail: `Downloading ${url}...` });
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch chart archive (${res.status}): ${url}`);
    }
    const buf = await res.arrayBuffer();
    return this.loadArchiveBytes(buf, overrideMeta);
  }

  /** Pre-warm WebGL2 pipeline and shaders before play() to eliminate frame-0 stutter. */
  public prepare(): void {
    if (!this.chart) return;
    this.renderFrame(-1.0);
  }

  public async setBackgroundUrl(url: string): Promise<void> {
    if (!url) {
      await this.renderer.setBackgroundBlob(null, this.config.backgroundBlur);
      return;
    }
    const res = await fetch(url);
    if (res.ok) {
      const blob = await res.blob();
      await this.renderer.setBackgroundBlob(blob, this.config.backgroundBlur);
    }
  }

  public async setFontUrl(url: string): Promise<void> {
    if (!url) return;
    const face = new FontFace('PhigrosCustom', `url(${url})`);
    await face.load();
    document.fonts.add(face);
    const family = '"PhigrosCustom", "Phigros", "Noto Sans SC", system-ui, sans-serif';
    this.hud.setFontFamily(family);
    this.renderer.setFontFamily(family);
  }

  public resetData(): void {
    if (!this.chart) return;
    this.judge.reset(this.chart);
    this.renderer.hitEffects.length = 0;
    this.renderer.badEffects.length = 0;
    this.capturedNoisePointers.clear();
    this.audio.setNoiseMuffle(false);
    this.input.clear();
  }

  public play(): void {
    if (!this.chart) return;
    this.resetData();
    const startFrom = this.practice.active
      ? Math.max(0, this.practice.startTime)
      : this.config.showTransition
        ? -1.2
        : 0;
    if (this.practice.active && this.practice.startTime > 0) {
      this.judge.skipBefore(this.practice.startTime);
    }
    this.audio.setPlaybackRate(this.practice.active ? this.practice.speed : 1.0);
    this.audio.play(startFrom);
    this.setState('playing');
    this.listeners.onPaused?.(false);
    this.startLoop();
  }

  public pause(): void {
    if (this.state !== 'playing') return;
    this.audio.pause();
    this.stopLoop();
    this.setState('paused');
    this.listeners.onPaused?.(true);
    this.renderFrame(this.getChartTime());
  }

  public resume(): void {
    if (this.state !== 'paused') return;
    this.audio.resume();
    this.setState('playing');
    this.listeners.onPaused?.(false);
    this.startLoop();
  }

  public togglePause(): void {
    if (this.state === 'playing') this.pause();
    else if (this.state === 'paused') this.resume();
  }

  public end(): void {
    this.audio.stop();
    this.stopLoop();
    this.setState('ended');
    this.listeners.onEnded?.(this.judge.getResult());
  }

  public setPracticeRange(startTime: number, endTime: number, speed = 1.0): void {
    this.practice = {
      active: true,
      startTime: Math.max(0, startTime),
      endTime: Math.max(startTime + 0.5, Math.min(this.totalDuration, endTime)),
      speed: Math.max(0.25, Math.min(2.0, speed)),
    };
  }

  public practicePreview(time: number): void {
    if (!this.chart) return;
    this.audio.seek(time);
    this.renderFrame(time);
  }

  public exitPractice(): void {
    this.practice.active = false;
    this.practice.speed = 1.0;
    this.audio.setPlaybackRate(1.0);
  }

  public setFlip(mode: FlipMode): void {
    this.config.flip = mode;
  }

  public capture(): string {
    // Re-render synchronously right before readback since preserveDrawingBuffer is false for mobile GPU speed
    if (this.chart) {
      this.renderFrame(this.getChartTime());
    }
    const out = document.createElement('canvas');
    out.width = this.glCanvas.width;
    out.height = this.glCanvas.height;
    const ctx = out.getContext('2d')!;
    ctx.drawImage(this.glCanvas, 0, 0);
    ctx.drawImage(this.hudCanvas, 0, 0);
    return out.toDataURL('image/png');
  }

  private getChartTime(perfNowMs = performance.now()): number {
    const songT = this.audio.getCurrentTime(perfNowMs);
    const chartOff = this.chart?.meta.offset ?? 0;
    const userOff = this.config.chartOffsetMs / 1000;
    return songT - chartOff - userOff;
  }

  private startLoop(): void {
    this.stopLoop();
    const tick = () => {
      if (this.state !== 'playing' || !this.chart) return;
      const now = performance.now();
      const t = this.getChartTime(now);
      const aspect = this.glCanvas.width / Math.max(1, this.glCanvas.height);

      // 1. Prepare exact line poses first -> 2. Run judge BEFORE render (0-frame HitFX & hitsound lag!)
      this.renderer.prepareLinePoses(this.chart, t, aspect);
      this.judge.update(
        t,
        aspect,
        this.config,
        this.input,
        (li) => this.renderer.getLineWorldPose(li),
        {
          onScheduleSfx: (note) => {
            const chartOff = this.chart?.meta.offset ?? 0;
            const userOff = this.config.chartOffsetMs / 1000;
            this.audio.playHitSoundAtSongTime(note.kind, note.hitsound, note.time + chartOff + userOff);
          },
          onHit: (note, perfect, wx, wy, rot, skipSfx) => {
            if (!skipSfx) {
              this.audio.playHitSound(note.kind, note.hitsound);
            }
            if (this.config.hitFxEnabled) {
              this.renderer.spawnHitFx(wx, wy, rot, t, perfect, note.tintHitEffects);
            }
          },
          onHoldTick: (note, wx, wy, rot) => {
            if (this.config.hitFxEnabled) {
              this.renderer.spawnHitFx(wx, wy, rot, t, true, note.tintHitEffects);
            }
          },
          onBad: (note, wx, wy, rot) => {
            this.renderer.spawnBadEffect(wx, wy, rot, t, note.size, note.highlight);
          },
        },
        this.capturedNoisePointers,
      );

      // 3. Render WebGL2 scene + HUD using freshly judged statuses & newly spawned HitFX
      this.renderFrame(t, true);

      // Emit progress at ~15Hz
      if (now - this.lastProgressEmitMs >= 66) {
        this.lastProgressEmitMs = now;
        const dur = this.totalDuration;
        this.listeners.onProgress?.({
          progress: dur > 0 ? Math.max(0, Math.min(1, t / dur)) : 0,
          time: Math.max(0, t),
          duration: dur,
          score: this.judge.score,
          combo: this.judge.combo,
          accuracy: this.judge.accuracy,
        });
      }

      // End condition (or practice loop end)
      const endLimit = this.practice.active ? this.practice.endTime : this.totalDuration;
      if (t >= endLimit) {
        if (this.practice.active) {
          this.play();
          return;
        }
        this.end();
        return;
      }

      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopLoop(): void {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  private renderFrame(time: number, posesPrepared = false): void {
    if (!this.chart) return;
    const aspect = this.glCanvas.width / Math.max(1, this.glCanvas.height);
    // PhiraiAd NoiseArea touch capture:
    // - Only active on charts that contain noiseAreas.
    // - Once a pointer presses inside an active NoiseArea, it is captured and keeps its crimson
    //   aura even when dragged outside the NoiseArea, until the pointer is released.
    const noiseTouches: Array<{ x: number; y: number; scale: number }> = [];
    if (this.config.noiseEnabled && this.chart.noiseAreas.length > 0) {
      const pointers = this.input.getActivePointers();
      const aliveIds = new Set<number>();
      for (let i = 0; i < pointers.length; i++) {
        const p = pointers[i];
        aliveIds.add(p.id);
        if (
          !this.capturedNoisePointers.has(p.id) &&
          isPointBlockedByNoise(this.chart.noiseAreas, time, p.nx, p.ny, aspect)
        ) {
          this.capturedNoisePointers.add(p.id);
        }
        if (this.capturedNoisePointers.has(p.id)) {
          noiseTouches.push({
            x: (p.nx * 0.5 + 0.5) * aspect,
            y: 0.5 - p.ny * 0.5,
            scale: 1,
          });
        }
      }
      for (const id of this.capturedNoisePointers) {
        if (!aliveIds.has(id)) this.capturedNoisePointers.delete(id);
      }
    } else {
      this.capturedNoisePointers.clear();
    }
    this.audio.setNoiseMuffle(this.state === 'playing' && this.capturedNoisePointers.size > 0);
    this.renderer.render(
      this.chart,
      time,
      this.config,
      this.judge.noteStatuses,
      this.judge.comboState,
      this.state === 'playing',
      noiseTouches,
      posesPrepared,
    );
    this.hud.render(
      this.chart,
      {
        score: this.judge.score,
        combo: this.judge.combo,
        accuracy: this.judge.accuracy,
        time,
        duration: this.totalDuration,
        autoplay: this.config.autoplay,
        paused: this.state === 'paused',
        pauseArmed: performance.now() <= this.pauseArmedUntilMs,
        comboState: this.judge.comboState,
        practice: this.practice,
      },
      this.config,
      this.renderer,
    );
  }

  public getArchive(): LoadedArchive | null {
    return this.archive;
  }

  public destroy(): void {
    this.stopLoop();
    this.resizeObserver.disconnect();
    this.input.destroy();
    this.audio.destroy();
    this.renderer.destroy();
    this.glCanvas.remove();
    this.hudCanvas.remove();
    this.setState('destroyed');
  }
}
