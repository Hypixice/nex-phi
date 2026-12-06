import type { AttachUITarget, Chart, PlayConfig, PracticeState } from '../core/types.ts';
import type { ChartRenderer } from './renderer.ts';

export interface HudSnapshot {
  score: number;
  combo: number;
  accuracy: number;
  time: number;
  duration: number;
  autoplay: boolean;
  paused: boolean;
  pauseArmed?: boolean;
  comboState: 'ap' | 'fc' | 'normal';
  practice: PracticeState;
}

/**
 * Crisp Phira-aligned Canvas2D HUD overlay rendered above the WebGL2 gameplay canvas.
 * - Clean light/thin typography (`300`/`400`), zero drop shadow, using bundled Phigros font.
 * - Phira-exact `attachUI` transforms (displacement + rotation/scale around each element's anchor).
 * - Pure Phira HUD layout (AP/FC indicated via judge-line color, no text under score).
 */
export class HudOverlay {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private fontFamily = '"Phigros", "Noto Sans SC", system-ui, sans-serif';
  private lastRenderKey = '';

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to acquire 2D context for HUD overlay.');
    }
    this.ctx = ctx;
  }

  public setFontFamily(family: string): void {
    this.fontFamily = family;
    this.lastRenderKey = '';
  }

  public invalidate(): void {
    this.lastRenderKey = '';
  }

  public render(
    chart: Chart,
    hud: HudSnapshot,
    config: PlayConfig,
    renderer: ChartRenderer,
  ): void {
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (w <= 0 || h <= 0) return;

    // Skip expensive fullscreen Canvas2D clear+text+GPU upload when nothing on the HUD changed
    const isIntro = config.showTransition && hud.time < 0;
    const hasAttach = renderer.hasAttachedUI();
    if (!isIntro && !hasAttach && !hud.practice.active) {
      const progBucket = hud.duration > 0 ? Math.floor((Math.max(0, Math.min(1, hud.time / hud.duration)) * w) / 4) : 0;
      const key = `${w}x${h}|${hud.score}|${hud.combo}|${hud.paused ? 1 : 0}|${hud.pauseArmed ? 1 : 0}|${hud.comboState}|${hud.autoplay ? 1 : 0}|${progBucket}|${chart.meta.name}|${chart.meta.level}`;
      if (key === this.lastRenderKey) return;
      this.lastRenderKey = key;
    } else {
      this.lastRenderKey = '';
    }

    ctx.clearRect(0, 0, w, h);

    // Smooth intro slide-in (when showTransition is enabled)
    let uiAlpha = 1;
    let slideOffset = 0;
    if (config.showTransition && hud.time < 0) {
      const p = Math.max(0, Math.min(1, 1 + hud.time / 1.0));
      const ease = 1 - Math.pow(1 - p, 3);
      uiAlpha = ease;
      slideOffset = (1 - ease) * (h * 0.08);
    }

    const scale = Math.min(w / 1280, h / 720);
    const padX = Math.round(36 * scale);
    const padY = Math.round(24 * scale);

    ctx.save();
    ctx.globalAlpha = uiAlpha;
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;

    /**
     * Phira-exact `attachUI` transform:
     * When line is at (0, 0), UI stays at its default screen position.
     * Translation = (pose.x * w/2, -pose.y * h/2); rotation & scale pivot around `(pivotX, pivotY)`.
     */
    const applyAttach = (
      target: AttachUITarget,
      pivotX: number,
      pivotY: number,
      drawFn: (colorCss: string) => void,
    ) => {
      const pose = renderer.getAttachedUIPose(target);
      ctx.save();
      let colorCss = '#ffffff';
      if (pose) {
        const a = Math.max(0, Math.min(1, pose.alpha));
        if (a <= 0.002) {
          ctx.restore();
          return;
        }
        ctx.globalAlpha *= a;
        const tx = pose.x * (w * 0.5);
        const ty = -pose.y * (h * 0.5);
        ctx.translate(tx + pivotX, ty + pivotY);
        ctx.rotate(-pose.rot);
        ctx.scale(pose.scaleX, pose.scaleY);
        ctx.translate(-pivotX, -pivotY);
        const r = Math.round(pose.color[0] * 255);
        const g = Math.round(pose.color[1] * 255);
        const b = Math.round(pose.color[2] * 255);
        colorCss = `rgb(${r}, ${g}, ${b})`;
      }
      drawFn(colorCss);
      ctx.restore();
    };

    // 1. Top progress bar (Phigros/Phira bold top bar with crisp white leading cap)
    const progress = hud.duration > 0 ? Math.max(0, Math.min(1, hud.time / hud.duration)) : 0;
    const barH = Math.max(8, Math.round(h * 0.0155));
    const tipW = Math.max(5, Math.round(h * 0.008));
    applyAttach('bar', 0, barH * 0.5, (col) => {
      ctx.fillStyle = col === '#ffffff' ? 'rgba(255, 255, 255, 0.62)' : col;
      ctx.fillRect(0, 0, w * progress, barH);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(Math.max(0, w * progress - tipW * 0.5), 0, tipW, barH);
    });

    // Practice range highlight on progress bar
    if (hud.practice.active && hud.duration > 0) {
      const x0 = Math.max(0, hud.practice.startTime / hud.duration) * w;
      const x1 = Math.min(1, hud.practice.endTime / hud.duration) * w;
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), barH + 2);
    }

    // 2. Pause button icon (Phire exact geometry + double-click confirmation circle)
    const pauseW = Math.max(3, Math.round(h * 0.0098));
    const pauseH = Math.round(pauseW * 3.5);
    const pauseX = Math.round(h * 0.046);
    const pauseY = Math.round(h * 0.036) - slideOffset;
    const pauseCx = pauseX + pauseW * 1.5;
    const pauseCy = pauseY + pauseH * 0.5;
    if (hud.pauseArmed) {
      ctx.save();
      ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.beginPath();
      ctx.arc(pauseCx, pauseCy, Math.round(h * 0.044), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    applyAttach('pause', pauseCx, pauseCy, (col) => {
      ctx.fillStyle = col;
      ctx.fillRect(pauseX, pauseY, pauseW, pauseH);
      ctx.fillRect(pauseX + pauseW * 2, pauseY, pauseW, pauseH);
    });

    // 3. Score (top-right, 7 digits zero-padded, normal/light weight, no bold, no shadow)
    const scoreX = w - padX;
    const scoreY = padY - 4 * scale - slideOffset;
    applyAttach('score', scoreX, scoreY, (col) => {
      const scoreText = String(Math.round(hud.score)).padStart(7, '0');
      ctx.font = `${Math.round(36 * scale)}px ${this.fontFamily}`;
      ctx.fillStyle = col;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'top';
      ctx.fillText(scoreText, scoreX, scoreY);
    });

    // 4. Combo (top-center, shown when combo >= 3, normal weight, no bold)
    if (hud.combo >= 3) {
      const comboX = w * 0.5;
      const comboNumY = padY - 8 * scale - slideOffset;
      applyAttach('combonumber', comboX, comboNumY + 24 * scale, (col) => {
        ctx.font = `${Math.round(46 * scale)}px ${this.fontFamily}`;
        ctx.fillStyle = col;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(String(hud.combo), comboX, comboNumY);
      });

      const comboLblY = padY + 40 * scale - slideOffset;
      applyAttach('combo', comboX, comboLblY + 6 * scale, (col) => {
        ctx.font = `${Math.round(13 * scale)}px ${this.fontFamily}`;
        ctx.fillStyle = col === '#ffffff' ? 'rgba(255, 255, 255, 0.88)' : col;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(hud.autoplay ? 'AUTOPLAY' : 'COMBO', comboX, comboLblY);
      });
    }

    // 5. Song name (bottom-left, Phire 0.505/0.72 ratio to score -> 25 * scale)
    const nameX = padX;
    const nameY = h - padY + slideOffset;
    applyAttach('name', nameX, nameY, (col) => {
      ctx.font = `${Math.round(25 * scale)}px ${this.fontFamily}`;
      ctx.fillStyle = col === '#ffffff' ? 'rgba(255, 255, 255, 0.94)' : col;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(chart.meta.name || 'Untitled', nameX, nameY);
    });

    // 6. Level (bottom-right, Phire 0.505/0.72 ratio to score -> 25 * scale)
    const levelX = w - padX;
    const levelY = h - padY + slideOffset;
    applyAttach('level', levelX, levelY, (col) => {
      const levelText = chart.meta.level || '';
      if (!levelText) return;
      ctx.font = `${Math.round(25 * scale)}px ${this.fontFamily}`;
      ctx.fillStyle = col === '#ffffff' ? 'rgba(255, 255, 255, 0.94)' : col;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillText(levelText, levelX, levelY);
    });

    // 7. Practice badge if active
    if (hud.practice.active) {
      ctx.font = `400 ${Math.round(13 * scale)}px ${this.fontFamily}`;
      ctx.fillStyle = '#38bdf8';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(
        `PRACTICE ${hud.practice.speed.toFixed(2)}x`,
        padX + 26 * scale,
        padY + 2 * scale,
      );
    }

    ctx.restore();
  }

  /** Hit-test whether a screen tap hits the top-left pause area. */
  public isPauseButtonHit(clientX: number, clientY: number): boolean {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const nx = (clientX - rect.left) / rect.width;
    const ny = (clientY - rect.top) / rect.height;
    return nx >= 0 && nx <= 0.085 && ny >= 0 && ny <= 0.11;
  }
}
