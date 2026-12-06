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

const postParentEvent = (event: string, data?: unknown) => {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ namespace: 'twphigros', type: 'event', event, data }, '*');
  }
};

const player = new PhiPlayer(stageEl, {
  onState: (st) => {
    postParentEvent('state', st);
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
      postParentEvent('paused', true);
    }
  },
  onProgress: (prog) => {
    postParentEvent('progress', prog);
  },
  onEnded: (res) => {
    postParentEvent('ended', res);
    if (!isEmbedded) {
      statusLineEl.textContent = `结算：${res.score} (${res.grade}) · ACC ${(res.accuracy * 100).toFixed(2)}%`;
      appendLog(
        `Ended: score=${res.score} grade=${res.grade} P=${res.perfect} G=${res.good} B=${res.bad} M=${res.miss} maxCombo=${res.maxCombo}`,
      );
    }
  },
  onError: (err) => {
    postParentEvent('error', err);
    appendLog(`ERROR: ${err}`);
  },
  onLoadLog: (ev) => {
    postParentEvent('loadLog', ev);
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

  // Performance HUD (FPS / frame ms / resolution / active noise areas)
  const swPerf = document.getElementById('sw-perf') as HTMLElement & { checked: boolean };
  const perfHud = document.getElementById('perf-hud')!;
  let perfEnabled = false;
  let perfFrames = 0;
  let perfLastTime = performance.now();
  let perfFrameStart = performance.now();

  const perfLoop = () => {
    if (!perfEnabled) return;
    const now = performance.now();
    const dt = now - perfFrameStart;
    perfFrameStart = now;
    perfFrames++;
    if (now - perfLastTime >= 400) {
      const fps = Math.round((perfFrames * 1000) / (now - perfLastTime));
      const glCanvas = stageEl.querySelector('canvas');
      const resStr = glCanvas ? `${glCanvas.width}×${glCanvas.height}` : '-';
      const noiseCnt = player.renderer.noiseRenderer.lastActiveCount;
      const fxCnt = player.renderer.hitEffects.length;
      perfHud.textContent = `FPS: ${fps} (${dt.toFixed(1)} ms)\nRES: ${resStr}\nHitFX: ${fxCnt} | Noise: ${noiseCnt}`;
      perfFrames = 0;
      perfLastTime = now;
    }
    requestAnimationFrame(perfLoop);
  };

  swPerf.addEventListener('change', () => {
    perfEnabled = Boolean(swPerf.checked);
    perfHud.hidden = !perfEnabled;
    if (perfEnabled) {
      perfFrames = 0;
      perfLastTime = performance.now();
      perfFrameStart = performance.now();
      requestAnimationFrame(perfLoop);
    }
  });
}
