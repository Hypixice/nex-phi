import 'mdui/mdui.css';
import { setColorScheme } from 'mdui/functions/setColorScheme.js';
import 'mdui/components/button.js';
import 'mdui/components/card.js';
import 'mdui/components/divider.js';
import 'mdui/components/slider.js';
import 'mdui/components/switch.js';
import 'mdui/components/top-app-bar.js';
import 'mdui/components/top-app-bar-title.js';
import './style.css';

// Apply Material 3 Blue theme across all MDUI 2 components
setColorScheme('#2196f3');

import { PhiPlayer } from './player.ts';
import { attachTwphigrosRpcBridge } from './rpc/bridge.ts';

const params = new URLSearchParams(window.location.search);
const isEmbedded = params.get('embedded') === '1' || window.parent !== window;

if (isEmbedded) {
  document.body.classList.add('embedded');
}

const stageEl = document.getElementById('stage')!;
const emptyHintEl = document.getElementById('empty-hint')!;
const statusLineEl = document.getElementById('status-line')!;
const logBoxEl = document.getElementById('log-box')!;

const appendLog = (line: string) => {
  if (isEmbedded) return;
  const ts = new Date().toTimeString().slice(0, 8);
  logBoxEl.textContent = `[${ts}] ${line}\n` + (logBoxEl.textContent ?? '').slice(0, 4000);
};

const postParentEvent = (event: string, data?: unknown, flat?: Record<string, unknown>) => {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(
      { namespace: 'twphigros', type: 'event', event, data, ...(flat ?? {}) },
      '*',
    );
  }
};

const player = new PhiPlayer(stageEl, {
  onState: (st) => {
    postParentEvent('state', st, { state: st });
    if (!isEmbedded) {
      statusLineEl.textContent = `状态：${st}`;
      const btnPlay = document.getElementById('btn-play') as HTMLButtonElement | null;
      const btnPause = document.getElementById('btn-pause') as HTMLButtonElement | null;
      if (btnPlay) btnPlay.disabled = st === 'uncreated' || st === 'destroyed';
      if (btnPause) {
        btnPause.disabled = st !== 'playing' && st !== 'paused';
        btnPause.textContent = st === 'paused' ? '继续' : '暂停';
      }
    }
  },
  onPaused: (paused) => {
    // Only emit 'paused' event when actually paused (twphigros play-host treats any 'paused' event as pause)
    if (paused) {
      postParentEvent('paused', true, { paused: true });
    }
  },
  onProgress: (prog) => {
    postParentEvent('progress', prog, { progress: prog });
  },
  onEnded: (res) => {
    postParentEvent('ended', res, {
      ...res,
      combo: res.maxCombo,
      goodEarly: res.early,
      goodLate: res.late,
    });
    if (!isEmbedded) {
      statusLineEl.textContent = `结算：${res.score} (${res.grade}) · ACC ${(res.accuracy * 100).toFixed(2)}%`;
      appendLog(
        `Ended: score=${res.score} grade=${res.grade} P=${res.perfect} G=${res.good} B=${res.bad} M=${res.miss} maxCombo=${res.maxCombo}`,
      );
    }
  },
  onError: (err) => {
    postParentEvent('error', err, { error: err });
    appendLog(`ERROR: ${err}`);
  },
  onLoadLog: (ev) => {
    postParentEvent('loadLog', ev, { stage: ev.stage, detail: ev.detail });
    appendLog(`[${ev.stage}] ${ev.detail ?? ''}`);
  },
});

// Always attach twphigros RPC bridge when inside iframe (or available for automation)
attachTwphigrosRpcBridge(player, stageEl);

// Standalone UI wiring
if (!isEmbedded) {
  const inputChart = document.getElementById('input-chart') as HTMLInputElement;
  const inputPack = document.getElementById('input-pack') as HTMLInputElement;
  const btnUploadChart = document.getElementById('btn-upload-chart')!;
  const btnUploadChartHero = document.getElementById('btn-upload-chart-hero')!;
  const btnUploadPack = document.getElementById('btn-upload-pack')!;
  const btnPlay = document.getElementById('btn-play')!;
  const btnPause = document.getElementById('btn-pause')!;

  const triggerChartPick = () => inputChart.click();
  btnUploadChart.addEventListener('click', triggerChartPick);
  btnUploadChartHero.addEventListener('click', triggerChartPick);
  btnUploadPack.addEventListener('click', () => inputPack.click());

  inputChart.addEventListener('change', async () => {
    const file = inputChart.files?.[0];
    if (!file) return;
    try {
      statusLineEl.textContent = `正在加载 ${file.name}…`;
      const buf = await file.arrayBuffer();
      const chart = await player.loadArchiveBytes(buf);
      emptyHintEl.style.display = 'none';
      statusLineEl.textContent = `已就绪：${chart.meta.name} (${chart.noteCount} notes · ${chart.format.toUpperCase()})`;
    } catch (err) {
      statusLineEl.textContent = `加载失败：${String(err)}`;
      appendLog(`Load failed: ${String(err)}`);
    } finally {
      inputChart.value = '';
    }
  });

  inputPack.addEventListener('change', async () => {
    const file = inputPack.files?.[0];
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      await player.setResourcePack(buf);
      appendLog(`Loaded PhiPack: ${file.name}`);
    } catch (err) {
      appendLog(`PhiPack failed: ${String(err)}`);
    } finally {
      inputPack.value = '';
    }
  });

  btnPlay.addEventListener('click', () => {
    void player.audio.unlock();
    player.play();
  });

  btnPause.addEventListener('click', () => {
    player.togglePause();
  });

  const swAuto = document.getElementById('sw-autoplay') as HTMLElement & { checked: boolean };
  const swKb = document.getElementById('sw-keyboard') as HTMLElement & { checked: boolean };
  const swHl = document.getElementById('sw-highlight') as HTMLElement & { checked: boolean };
  const swSh = document.getElementById('sw-shader') as HTMLElement & { checked: boolean };

  swAuto.addEventListener('change', () => {
    player.config.autoplay = Boolean(swAuto.checked);
  });
  swKb.addEventListener('change', () => {
    player.config.keyboardPlay = Boolean(swKb.checked);
    player.input.setKeyboardEnabled(player.config.keyboardPlay);
  });
  swHl.addEventListener('change', () => {
    player.config.highlightMulti = Boolean(swHl.checked);
  });
  swSh.addEventListener('change', () => {
    player.config.shaderEnabled = Boolean(swSh.checked);
  });

  const slScale = document.getElementById('sl-note-scale') as HTMLElement & { value: number };
  const valScale = document.getElementById('val-note-scale')!;
  slScale.addEventListener('input', () => {
    const v = Number(slScale.value) || 1;
    player.config.noteScale = v;
    valScale.textContent = `${v.toFixed(2)}x`;
  });

  const slDim = document.getElementById('sl-bg-dim') as HTMLElement & { value: number };
  const valDim = document.getElementById('val-bg-dim')!;
  slDim.addEventListener('input', () => {
    const v = Number(slDim.value) || 0;
    player.config.backgroundDim = v / 100;
    valDim.textContent = `${Math.round(v)}%`;
  });

  const slOffset = document.getElementById('sl-offset') as HTMLElement & { value: number };
  const valOffset = document.getElementById('val-offset')!;
  slOffset.addEventListener('input', () => {
    const v = Number(slOffset.value) || 0;
    player.config.chartOffsetMs = v;
    valOffset.textContent = `${Math.round(v)} ms`;
  });

  // Fullscreen & Web Fullscreen
  const stageWrap = document.getElementById('stage-wrap')!;
  const btnFs = document.getElementById('btn-fs')!;
  const btnWebFs = document.getElementById('btn-web-fs')!;
  const btnExitWebFs = document.getElementById('btn-exit-web-fs')!;

  const setWebFullscreen = (enabled: boolean) => {
    document.body.classList.toggle('web-fullscreen', enabled);
    btnExitWebFs.hidden = !enabled;
    player.resize();
  };

  btnWebFs.addEventListener('click', () => {
    setWebFullscreen(!document.body.classList.contains('web-fullscreen'));
  });
  btnExitWebFs.addEventListener('click', () => setWebFullscreen(false));
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('web-fullscreen')) {
      setWebFullscreen(false);
    }
  });

  btnFs.addEventListener('click', () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void stageWrap.requestFullscreen().catch(() => {});
    }
  });
  document.addEventListener('fullscreenchange', () => {
    btnFs.textContent = document.fullscreenElement ? '退出全屏' : '全屏';
    player.resize();
  });

  // Low Quality Mode
  const swLowQ = document.getElementById('sw-low-quality') as HTMLElement & { checked: boolean };
  swLowQ.addEventListener('change', () => {
    const low = Boolean(swLowQ.checked);
    player.config.renderScale = low ? 0.65 : 1.0;
    player.config.noiseLowPerf = low;
    player.config.backgroundBlur = !low;
    player.resize();
    appendLog(`画质模式：${low ? '低画质 (0.65x)' : '标准画质 (1.0x)'}`);
  });

  // Detailed Performance Monitor HUD (Phigros++ style: FPS / worst / hitches / memory / 150-frame graph)
  const swPerf = document.getElementById('sw-perf') as HTMLElement & { checked: boolean };
  const perfHud = document.getElementById('perf-hud')!;
  const PERF_SAMPLES = 150;
  const PERF_W = 280;
  const PERF_H = 50;
  perfHud.innerHTML = `<div class="perf-hud-text"></div><canvas class="perf-hud-graph" width="${PERF_W}" height="${PERF_H}"></canvas>`;
  const perfTextEl = perfHud.querySelector('.perf-hud-text') as HTMLDivElement;
  const perfCanvas = perfHud.querySelector('.perf-hud-graph') as HTMLCanvasElement;
  const perfCtx = perfCanvas.getContext('2d');

  let perfEnabled = false;
  let perfFrameStart = performance.now();
  let perfLastText = 0;
  const perfRing = new Float32Array(PERF_SAMPLES);
  let perfIdx = 0;
  let perfFilled = 0;
  let perfHitches = 0;
  let perfLastHitchMs = 0;
  let perfLastHitchAt = 0;
  let perfDropped = 0;
  let perfEstHz = 60;

  const perfLoop = (now: number) => {
    if (!perfEnabled) return;
    const dtMs = Math.max(0.1, now - perfFrameStart);
    perfFrameStart = now;

    perfRing[perfIdx] = dtMs;
    perfIdx = (perfIdx + 1) % PERF_SAMPLES;
    if (perfFilled < PERF_SAMPLES) perfFilled++;

    if (dtMs > 3.5 && dtMs < 18) {
      const hz = 1000 / dtMs;
      if (hz > 200) perfEstHz = 240;
      else if (hz > 130) perfEstHz = 144;
      else if (hz > 105) perfEstHz = 120;
      else if (hz > 78) perfEstHz = 90;
      else perfEstHz = 60;
    }

    const budgetMs = 1000 / perfEstHz;
    if (dtMs > Math.max(33.3, budgetMs * 2.1)) {
      perfHitches++;
      perfLastHitchMs = dtMs;
      perfLastHitchAt = now;
      perfDropped += Math.max(1, Math.round(dtMs / budgetMs) - 1);
    }

    if (perfCtx) {
      perfCtx.clearRect(0, 0, PERF_W, PERF_H);
      perfCtx.fillStyle = 'rgba(0, 0, 0, 0.42)';
      perfCtx.fillRect(0, 0, PERF_W, PERF_H);
      const maxMs = 50;
      const barW = PERF_W / PERF_SAMPLES;
      const start = (perfIdx - perfFilled + PERF_SAMPLES) % PERF_SAMPLES;
      for (let i = 0; i < perfFilled; i++) {
        const ms = perfRing[(start + i) % PERF_SAMPLES];
        const h = Math.min(PERF_H, Math.max(1, (ms / maxMs) * PERF_H));
        if (ms > 33.3) perfCtx.fillStyle = '#f87171';
        else if (ms > Math.max(20, budgetMs * 1.35)) perfCtx.fillStyle = '#fbbf24';
        else perfCtx.fillStyle = '#6ee7b7';
        perfCtx.fillRect(i * barW, PERF_H - h, Math.max(1, barW - 0.35), h);
      }
      const refY = Math.round(PERF_H - (budgetMs / maxMs) * PERF_H) + 0.5;
      perfCtx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
      perfCtx.lineWidth = 1;
      perfCtx.beginPath();
      perfCtx.moveTo(0, refY);
      perfCtx.lineTo(PERF_W, refY);
      perfCtx.stroke();
    }

    if (now - perfLastText >= 160) {
      perfLastText = now;
      const count = Math.min(perfFilled, 60);
      let sum = 0;
      let worst = 0;
      for (let i = 0; i < count; i++) {
        const v = perfRing[(perfIdx - 1 - i + PERF_SAMPLES) % PERF_SAMPLES];
        sum += v;
        if (v > worst) worst = v;
      }
      const avgMs = count > 0 ? sum / count : budgetMs;
      const fps = avgMs > 0 ? Math.round(1000 / avgMs) : 0;
      const fpsCls = fps < 30 ? 'c-red' : fps < 52 ? 'c-warn' : 'c-ok';
      const avgCls = avgMs > 33.3 ? 'c-red' : avgMs > 20 ? 'c-warn' : 'c-ok';
      const worstCls = worst > 50 ? 'c-red' : worst > 28 ? 'c-warn' : '';
      const hitchAgo = perfLastHitchAt > 0 ? `${Math.max(0, Math.round((now - perfLastHitchAt) / 1000))} s ago` : 'never';
      const perfMem = (performance as Performance & {
        memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number };
      }).memory;
      const memLine = perfMem
        ? `memory ${(perfMem.usedJSHeapSize / 1048576).toFixed(1)} MB / ${Math.round(perfMem.jsHeapSizeLimit / 1048576)} MB`
        : 'memory N/A';
      const glCanvas = stageEl.querySelector('canvas');
      const resStr = glCanvas ? `${glCanvas.width}×${glCanvas.height}` : '-';
      const noiseCnt = player.renderer.noiseRenderer.lastActiveCount;
      const fxCnt = player.renderer.hitEffects.length;
      const b = player.renderer.batcher;
      const gpuShort = b.rendererInfo.length > 42 ? b.rendererInfo.slice(0, 42) + '…' : b.rendererInfo;
      perfTextEl.innerHTML =
        `<div><span class="${fpsCls}">${fps} fps</span> at ${perfEstHz} Hz, <span class="${avgCls}">${avgMs.toFixed(1)} ms</span>, <span class="${worstCls}">${worst.toFixed(1)} ms</span> worst, ${perfDropped} dropped</div>` +
        `<div>${perfHitches} hitches, last ${Math.round(perfLastHitchMs)} ms ${hitchAgo}</div>` +
        `<div>${memLine}</div>` +
        `<div>GL: ${gpuShort} (${b.isSoftwareRenderer ? 'SW' : 'HW'}, AA ${b.antialiasEnabled ? 'on' : 'off'}, DC ${b.lastDrawCalls})</div>` +
        `<div>nex-phi: ${resStr}, HitFX ${fxCnt}, Noise ${noiseCnt}</div>`;
    }
    requestAnimationFrame(perfLoop);
  };

  swPerf.addEventListener('change', () => {
    perfEnabled = Boolean(swPerf.checked);
    perfHud.hidden = !perfEnabled;
    if (perfEnabled) {
      perfRing.fill(0);
      perfIdx = 0;
      perfFilled = 0;
      perfHitches = 0;
      perfLastHitchMs = 0;
      perfLastHitchAt = 0;
      perfDropped = 0;
      perfLastText = 0;
      perfFrameStart = performance.now();
      requestAnimationFrame(perfLoop);
    }
  });
}
