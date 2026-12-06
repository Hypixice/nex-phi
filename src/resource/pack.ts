import JSZip from 'jszip';
import type { RGBA } from '../core/types.ts';

export interface PhiPackInfo {
  name: string;
  author: string;
  /** [tailTopPx, headBottomPx] in hold.png (Phira convention). */
  holdAtlas: readonly [number, number];
  /** [tailTopPx, headBottomPx] in hold_mh.png. */
  holdAtlasMH: readonly [number, number];
  /** [cols, rows] in hit_fx.png spritesheet. */
  hitFx: readonly [number, number];
  hitFxDuration: number;
  hitFxScale: number;
  hitFxRotate: boolean;
  hitFxTinted: boolean;
  hideParticles: boolean;
  holdKeepHead: boolean;
  holdRepeat: boolean;
  holdCompact: boolean;
  colorPerfect: RGBA;
  colorGood: RGBA;
}

export interface ResourcePackAssets {
  info: PhiPackInfo;
  click: HTMLCanvasElement | ImageBitmap;
  clickMH: HTMLCanvasElement | ImageBitmap;
  drag: HTMLCanvasElement | ImageBitmap;
  dragMH: HTMLCanvasElement | ImageBitmap;
  flick: HTMLCanvasElement | ImageBitmap;
  flickMH: HTMLCanvasElement | ImageBitmap;
  hold: HTMLCanvasElement | ImageBitmap;
  holdMH: HTMLCanvasElement | ImageBitmap;
  hitFx: HTMLCanvasElement | ImageBitmap;
  sfxClick?: ArrayBuffer;
  sfxDrag?: ArrayBuffer;
  sfxFlick?: ArrayBuffer;
}

export function createDefaultPackInfo(): PhiPackInfo {
  return {
    name: 'PhiPlay Clean Default',
    author: 'phiplay-core',
    holdAtlas: [48, 48],
    holdAtlasMH: [48, 48],
    hitFx: [5, 6],
    hitFxDuration: 0.5,
    hitFxScale: 1.0,
    hitFxRotate: false,
    hitFxTinted: true,
    hideParticles: false,
    holdKeepHead: false,
    holdRepeat: false,
    holdCompact: false,
    colorPerfect: [1.0, 236 / 255, 159 / 255, 225 / 255],
    colorGood: [180 / 255, 225 / 255, 1.0, 235 / 255],
  };
}

function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  return [c, ctx];
}

function drawNoteBar(
  w: number,
  h: number,
  fillMain: string,
  fillCore: string,
  highlight: boolean,
): HTMLCanvasElement {
  const [c, ctx] = makeCanvas(w, h);
  const padX = highlight ? 10 : 14;
  const padY = highlight ? 8 : 12;

  if (highlight) {
    ctx.fillStyle = '#ffe566';
    ctx.fillRect(padX - 6, padY - 5, w - (padX - 6) * 2, h - (padY - 5) * 2);
  }

  // Outer sleek bevel bar
  const grad = ctx.createLinearGradient(0, padY, 0, h - padY);
  grad.addColorStop(0, fillCore);
  grad.addColorStop(0.5, fillMain);
  grad.addColorStop(1, fillCore);
  ctx.fillStyle = grad;
  ctx.fillRect(padX, padY, w - padX * 2, h - padY * 2);

  // Subtle white center stripe
  ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
  ctx.fillRect(padX + 8, h * 0.5 - 3, w - (padX + 8) * 2, 6);
  return c;
}

function drawHoldAtlas(highlight: boolean): HTMLCanvasElement {
  // Single seamless vertical texture: top 48px = tail, middle 160px = body, bottom 48px = head
  const w = 256;
  const tailH = 48;
  const bodyH = 160;
  const headH = 48;
  const totalH = tailH + bodyH + headH;
  const [c, ctx] = makeCanvas(w, totalH);

  const padX = highlight ? 10 : 14;
  const innerW = w - padX * 2;

  // Body (semi-translucent cyan/gold energy ribbon)
  const bodyGrad = ctx.createLinearGradient(padX, 0, w - padX, 0);
  bodyGrad.addColorStop(0, highlight ? 'rgba(255, 226, 102, 0.82)' : 'rgba(56, 189, 248, 0.78)');
  bodyGrad.addColorStop(0.2, highlight ? 'rgba(130, 224, 255, 0.72)' : 'rgba(125, 211, 252, 0.72)');
  bodyGrad.addColorStop(0.8, highlight ? 'rgba(130, 224, 255, 0.72)' : 'rgba(125, 211, 252, 0.72)');
  bodyGrad.addColorStop(1, highlight ? 'rgba(255, 226, 102, 0.82)' : 'rgba(56, 189, 248, 0.78)');
  ctx.fillStyle = bodyGrad;
  ctx.fillRect(padX + 6, tailH, innerW - 12, bodyH);

  // Tail cap (top 0..tailH)
  ctx.fillStyle = highlight ? '#ffe566' : '#7dd3fc';
  ctx.fillRect(padX + 6, tailH - 18, innerW - 12, 18);
  ctx.fillStyle = 'rgba(255,255,255,0.9)';
  ctx.fillRect(padX + 10, tailH - 12, innerW - 20, 6);

  // Head cap (bottom tailH+bodyH..totalH)
  if (highlight) {
    ctx.fillStyle = '#ffe566';
    ctx.fillRect(padX - 6, tailH + bodyH, innerW + 12, headH - 6);
  }
  ctx.fillStyle = '#38bdf8';
  ctx.fillRect(padX, tailH + bodyH + 4, innerW, headH - 14);
  ctx.fillStyle = 'rgba(255,255,255,0.92)';
  ctx.fillRect(padX + 10, tailH + bodyH + 14, innerW - 20, 7);

  return c;
}

function drawHitFxSheet(cols: number, rows: number): HTMLCanvasElement {
  const cell = 128;
  const [c, ctx] = makeCanvas(cols * cell, rows * cell);
  const total = cols * rows;

  for (let idx = 0; idx < total; idx++) {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const cx = col * cell + cell * 0.5;
    const cy = row * cell + cell * 0.5;
    const t = idx / Math.max(1, total - 1);
    const alpha = Math.max(0, 1 - t * t);
    const size = cell * (0.24 + 0.58 * (1 - Math.pow(1 - t, 3)));

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(Math.PI * 0.25 * (0.2 + t * 0.35));
    ctx.strokeStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
    ctx.lineWidth = Math.max(1.5, 6 * (1 - t));
    ctx.strokeRect(-size * 0.5, -size * 0.5, size, size);

    // Inner glow ring
    ctx.strokeStyle = `rgba(255, 255, 255, ${(alpha * 0.55).toFixed(3)})`;
    ctx.lineWidth = Math.max(1, 3 * (1 - t));
    ctx.beginPath();
    ctx.arc(0, 0, size * 0.36, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
  return c;
}

/**
 * Create a clean-room procedural default resource pack (zero external/copyrighted files).
 */
export function createProceduralDefaultPack(): ResourcePackAssets {
  const info = createDefaultPackInfo();
  return {
    info,
    click: drawNoteBar(256, 54, '#22c7f5', '#7ce6ff', false),
    clickMH: drawNoteBar(256, 58, '#22c7f5', '#7ce6ff', true),
    drag: drawNoteBar(256, 46, '#facc15', '#fef08a', false),
    dragMH: drawNoteBar(256, 52, '#facc15', '#fef08a', true),
    flick: drawNoteBar(256, 54, '#fb477a', '#fda4af', false),
    flickMH: drawNoteBar(256, 58, '#fb477a', '#fda4af', true),
    hold: drawHoldAtlas(false),
    holdMH: drawHoldAtlas(true),
    hitFx: drawHitFxSheet(info.hitFx[0], info.hitFx[1]),
  };
}

function parseColorU32(val: string | number | undefined, fallback: RGBA): RGBA {
  if (val === undefined) return fallback;
  let num: number;
  if (typeof val === 'number') {
    num = val >>> 0;
  } else {
    const clean = val.trim().replace(/^0x/i, '').replace(/^#/, '');
    num = parseInt(clean, 16) >>> 0;
    if (!Number.isFinite(num)) return fallback;
  }
  // Phira convention: > 0xffffff is 0xAARRGGBB; <= 0xffffff is 0xRRGGBB with alpha=1.0
  const hasAlpha = num > 0xffffff;
  const a = hasAlpha ? ((num >>> 24) & 0xff) / 255 : 1.0;
  const r = ((num >>> 16) & 0xff) / 255;
  const g = ((num >>> 8) & 0xff) / 255;
  const b = (num & 0xff) / 255;
  return [r, g, b, a];
}

function parsePair(val: string | undefined, fallback: readonly [number, number]): readonly [number, number] {
  if (!val) return fallback;
  const m = val.match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  if (!m) return fallback;
  return [Number(m[1]), Number(m[2])];
}

function parsePackYaml(text: string): PhiPackInfo {
  const info = createDefaultPackInfo();
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
    switch (k) {
      case 'name':
        info.name = v;
        break;
      case 'author':
        info.author = v;
        break;
      case 'holdAtlas':
        info.holdAtlas = parsePair(v, info.holdAtlas);
        break;
      case 'holdAtlasMH':
        info.holdAtlasMH = parsePair(v, info.holdAtlasMH);
        break;
      case 'hitFx':
        info.hitFx = parsePair(v, info.hitFx);
        break;
      case 'hitFxDuration':
        info.hitFxDuration = Number(v) || info.hitFxDuration;
        break;
      case 'hitFxScale':
        info.hitFxScale = Number(v) || info.hitFxScale;
        break;
      case 'hitFxRotate':
        info.hitFxRotate = v.toLowerCase() === 'true';
        break;
      case 'hitFxTinted':
        info.hitFxTinted = v.toLowerCase() !== 'false';
        break;
      case 'hideParticles':
        info.hideParticles = v.toLowerCase() === 'true';
        break;
      case 'holdKeepHead':
        info.holdKeepHead = v.toLowerCase() === 'true';
        break;
      case 'holdRepeat':
        info.holdRepeat = v.toLowerCase() === 'true';
        break;
      case 'holdCompact':
        info.holdCompact = v.toLowerCase() === 'true';
        break;
      case 'colorPerfect':
        info.colorPerfect = parseColorU32(v, info.colorPerfect);
        break;
      case 'colorGood':
        info.colorGood = parseColorU32(v, info.colorGood);
        break;
    }
  }
  return info;
}

/**
 * Load a Phira-compatible PhiPack (`.zip` / `.pack`) resource pack.
 * Any missing sprite or audio falls back cleanly to the procedural default.
 */
export async function loadPhiPack(bytes: ArrayBuffer): Promise<ResourcePackAssets> {
  const fallback = createProceduralDefaultPack();
  const zip = await JSZip.loadAsync(bytes);

  const byName = new Map<string, JSZip.JSZipObject>();
  zip.forEach((path, obj) => {
    if (obj.dir) return;
    const base = path.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
    byName.set(base, obj);
  });

  let info = fallback.info;
  const infoFile = byName.get('info.yml') ?? byName.get('info.yaml');
  if (infoFile) {
    info = parsePackYaml(await infoFile.async('string'));
  }

  const loadBitmap = async (
    name: string,
    def: HTMLCanvasElement | ImageBitmap,
  ): Promise<HTMLCanvasElement | ImageBitmap> => {
    const f = byName.get(name);
    if (!f) return def;
    const blob = await f.async('blob');
    return await createImageBitmap(blob, { premultiplyAlpha: 'none' });
  };

  const loadAudio = async (name: string): Promise<ArrayBuffer | undefined> => {
    const f = byName.get(name);
    return f ? f.async('arraybuffer') : undefined;
  };

  const [click, clickMH, drag, dragMH, flick, flickMH, hold, holdMH, hitFx, sfxClick, sfxDrag, sfxFlick] =
    await Promise.all([
      loadBitmap('click.png', fallback.click),
      loadBitmap('click_mh.png', fallback.clickMH),
      loadBitmap('drag.png', fallback.drag),
      loadBitmap('drag_mh.png', fallback.dragMH),
      loadBitmap('flick.png', fallback.flick),
      loadBitmap('flick_mh.png', fallback.flickMH),
      loadBitmap('hold.png', fallback.hold),
      loadBitmap('hold_mh.png', fallback.holdMH),
      loadBitmap('hit_fx.png', fallback.hitFx),
      loadAudio('click.ogg'),
      loadAudio('drag.ogg'),
      loadAudio('flick.ogg'),
    ]);

  return {
    info,
    click,
    clickMH,
    drag,
    dragMH,
    flick,
    flickMH,
    hold,
    holdMH,
    hitFx,
    sfxClick,
    sfxDrag,
    sfxFlick,
  };
}
