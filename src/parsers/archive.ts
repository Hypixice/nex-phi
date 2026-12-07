import JSZip from 'jszip';
import type { LoadedArchive, LoadLogEvent } from '../core/types.ts';
import { parseExtraJson } from './extra.ts';
import { parseChartText } from './index.ts';

interface ChartInfo {
  name?: string;
  composer?: string;
  charter?: string;
  illustrator?: string;
  level?: string;
  chart?: string;
  music?: string;
  illustration?: string;
  offset?: number;
  aspectRatio?: number;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function baseName(p: string): string {
  const n = normalizePath(p);
  const idx = n.lastIndexOf('/');
  return idx >= 0 ? n.slice(idx + 1) : n;
}

function extOf(p: string): string {
  const b = baseName(p).toLowerCase();
  const idx = b.lastIndexOf('.');
  return idx >= 0 ? b.slice(idx) : '';
}

function parseSimpleYamlOrTxt(content: string): ChartInfo {
  const info: ChartInfo = {};
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx < 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    let val = line.slice(colonIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!val) continue;
    switch (key) {
      case 'name':
      case 'title':
        info.name = val;
        break;
      case 'composer':
      case 'artist':
        info.composer = val;
        break;
      case 'charter':
      case 'designer':
        info.charter = val;
        break;
      case 'illustrator':
      case 'illustration_author':
        info.illustrator = val;
        break;
      case 'level':
      case 'difficulty':
        info.level = val;
        break;
      case 'chart':
        info.chart = val;
        break;
      case 'music':
      case 'song':
      case 'audio':
        info.music = val;
        break;
      case 'illustration':
      case 'picture':
      case 'image':
      case 'bg':
        info.illustration = val;
        break;
      case 'offset':
        info.offset = Number(val);
        break;
      case 'aspectratio':
      case 'aspect_ratio':
        info.aspectRatio = Number(val);
        break;
    }
  }
  return info;
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const AUDIO_EXTS = new Set(['.ogg', '.mp3', '.wav', '.flac', '.m4a', '.aac', '.opus']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);
const SHADER_EXTS = new Set(['.fs', '.glsl', '.frag']);
const FONT_EXTS = new Set(['.ttf', '.otf', '.woff', '.woff2']);

/**
 * Load a `.pez` / `.zip` chart archive into a structured `LoadedArchive`.
 */
export async function loadChartArchive(
  data: ArrayBuffer | Uint8Array | Blob,
  onLog?: (ev: LoadLogEvent) => void,
): Promise<LoadedArchive> {
  onLog?.({ stage: 'unzip', detail: 'Opening chart archive...' });
  const zip = await JSZip.loadAsync(data);

  const entries = new Map<string, JSZip.JSZipObject>();
  const byBaseLower = new Map<string, string>();
  zip.forEach((relPath, obj) => {
    if (obj.dir) return;
    const norm = normalizePath(relPath);
    if (norm.startsWith('__MACOSX/')) return;
    entries.set(norm, obj);
    const bl = baseName(norm).toLowerCase();
    if (!byBaseLower.has(bl)) byBaseLower.set(bl, norm);
  });

  const findEntry = (hint?: string): string | undefined => {
    if (!hint) return undefined;
    const norm = normalizePath(hint);
    if (entries.has(norm)) return norm;
    const bl = baseName(norm).toLowerCase();
    return byBaseLower.get(bl);
  };

  // 1. Parse info.yml / info.txt / meta.json if present
  let info: ChartInfo = {};
  const infoPath =
    findEntry('info.yml') ??
    findEntry('info.yaml') ??
    findEntry('info.txt');
  if (infoPath) {
    const txt = await entries.get(infoPath)!.async('string');
    info = parseSimpleYamlOrTxt(txt);
  }

  // 2. Locate chart file
  let chartPath = findEntry(info.chart);
  if (!chartPath) {
    // Prefer largest .json (excluding extra.json / meta.json) or .pec
    const candidates: Array<{ path: string; priority: number }> = [];
    for (const p of entries.keys()) {
      const bl = baseName(p).toLowerCase();
      if (bl === 'extra.json' || bl === 'meta.json' || bl === 'info.json') continue;
      const ext = extOf(p);
      if (ext === '.json') candidates.push({ path: p, priority: 2 });
      else if (ext === '.pec') candidates.push({ path: p, priority: 1 });
    }
    candidates.sort((a, b) => b.priority - a.priority);
    chartPath = candidates[0]?.path;
  }

  if (!chartPath) {
    throw new Error('No chart file (.json / .pec) found inside archive.');
  }

  onLog?.({ stage: 'parse', detail: `Parsing ${baseName(chartPath)}...` });
  const chartText = await entries.get(chartPath)!.async('string');
  const chart = parseChartText(chartText);

  // Merge info.yml/info.txt metadata
  if (info.name) chart.meta.name = info.name;
  if (info.composer) chart.meta.composer = info.composer;
  if (info.charter) chart.meta.charter = info.charter;
  if (info.illustrator) chart.meta.illustrator = info.illustrator;
  if (info.level) chart.meta.level = info.level;
  if (typeof info.offset === 'number' && Number.isFinite(info.offset) && info.offset !== 0) {
    if (infoPath && (infoPath.toLowerCase().endsWith('.yml') || infoPath.toLowerCase().endsWith('.yaml'))) {
      chart.meta.offset += info.offset;
    } else if (chart.format !== 'rpe' && chart.meta.offset === 0) {
      chart.meta.offset = Math.abs(info.offset) > 10 ? info.offset / 1000 : info.offset;
    }
  }
  if (typeof info.aspectRatio === 'number' && Number.isFinite(info.aspectRatio) && info.aspectRatio > 0) {
    chart.meta.aspectRatio = info.aspectRatio;
  }

  // 3. Parse extra.json if present
  const extraPath = findEntry('extra.json');
  if (extraPath) {
    try {
      const extraText = await entries.get(extraPath)!.async('string');
      const parsed = parseExtraJson(JSON.parse(extraText), chart.bpmSegments);
      chart.effects = parsed.effects;
      chart.videos = parsed.videos;
      chart.noiseAreas = parsed.noiseAreas;
    } catch (err) {
      onLog?.({ stage: 'warn', detail: `Failed to parse extra.json: ${String(err)}` });
    }
  }

  // 4. Identify main music & background illustration (info.yml/txt -> RPE META -> archive fallback)
  let audioPath = findEntry(info.music) ?? findEntry(chart.meta.song);
  if (!audioPath) {
    for (const p of entries.keys()) {
      if (AUDIO_EXTS.has(extOf(p))) {
        audioPath = p;
        break;
      }
    }
  }

  let bgPath = findEntry(info.illustration) ?? findEntry(chart.meta.background);
  if (!bgPath) {
    // Pick first image not referenced as a custom line texture
    const lineTexSet = new Set<string>();
    for (const l of chart.lines) {
      if (l.kind.type === 'texture' || l.kind.type === 'gif') {
        lineTexSet.add(baseName(l.kind.imageName).toLowerCase());
      }
    }
    for (const p of entries.keys()) {
      if (IMAGE_EXTS.has(extOf(p)) && !lineTexSet.has(baseName(p).toLowerCase())) {
        bgPath = p;
        break;
      }
    }
  }

  onLog?.({ stage: 'assets', detail: 'Extracting audio, textures, shaders, and videos...' });

  let audioBytes: ArrayBuffer | undefined;
  if (audioPath) {
    audioBytes = await entries.get(audioPath)!.async('arraybuffer');
  }

  let backgroundBlob: Blob | undefined;
  if (bgPath) {
    backgroundBlob = await entries.get(bgPath)!.async('blob');
  }

  const images = new Map<string, Blob>();
  const hitsounds = new Map<string, ArrayBuffer>();
  const shaders = new Map<string, string>();
  const videos = new Map<string, Blob>();
  let fontBlob: Blob | undefined;

  const jobs: Promise<void>[] = [];
  for (const [p, obj] of entries.entries()) {
    if (p === chartPath || p === infoPath || p === extraPath) continue;
    const ext = extOf(p);
    const bn = baseName(p);

    if (IMAGE_EXTS.has(ext)) {
      jobs.push(
        obj.async('blob').then((blob) => {
          images.set(p, blob);
          images.set(bn, blob);
          images.set(bn.toLowerCase(), blob);
        }),
      );
    } else if (AUDIO_EXTS.has(ext) && p !== audioPath) {
      jobs.push(
        obj.async('arraybuffer').then((buf) => {
          hitsounds.set(p, buf);
          hitsounds.set(bn, buf);
          hitsounds.set(bn.toLowerCase(), buf);
        }),
      );
    } else if (SHADER_EXTS.has(ext)) {
      jobs.push(
        obj.async('string').then((src) => {
          shaders.set(p, src);
          shaders.set(bn, src);
        }),
      );
    } else if (VIDEO_EXTS.has(ext)) {
      jobs.push(
        obj.async('blob').then((blob) => {
          videos.set(p, blob);
          videos.set(bn, blob);
        }),
      );
    } else if (FONT_EXTS.has(ext) && !fontBlob) {
      jobs.push(
        obj.async('blob').then((blob) => {
          fontBlob = blob;
        }),
      );
    }
  }

  await Promise.all(jobs);
  onLog?.({ stage: 'parsed', detail: `${chart.meta.name} (${chart.lines.length} lines, ${chart.noteCount} notes)` });

  return {
    chart,
    audioBytes,
    audioName: audioPath ? baseName(audioPath) : undefined,
    backgroundBlob,
    backgroundName: bgPath ? baseName(bgPath) : undefined,
    images,
    hitsounds,
    shaders,
    videos,
    fontBlob,
  };
}
