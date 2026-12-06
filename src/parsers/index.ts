import type { Chart, Note } from '../core/types.ts';
import { parsePecChart } from './pec.ts';
import { parsePgsChart } from './pgs.ts';
import { parseRpeChart } from './rpe.ts';

/**
 * Mark simultaneous notes (within 1ms) as multi-hit highlighted (`note.highlight = true`).
 * Matches official Phigros / Phira simultaneous-note highlighting.
 */
export function computeMultiHitHighlights(chart: Chart): void {
  const realNotes: Note[] = [];
  for (let i = 0; i < chart.lines.length; i++) {
    const notes = chart.lines[i].notes;
    for (let j = 0; j < notes.length; j++) {
      if (!notes[j].fake) realNotes.push(notes[j]);
    }
  }
  if (realNotes.length < 2) return;

  realNotes.sort((a, b) => a.time - b.time);
  const EPS = 0.0015; // 1.5ms window
  for (let i = 0; i < realNotes.length - 1; i++) {
    if (Math.abs(realNotes[i + 1].time - realNotes[i].time) <= EPS) {
      realNotes[i].highlight = true;
      realNotes[i + 1].highlight = true;
    }
  }
}

/**
 * Auto-detect format (RPE JSON, official PGS JSON, or PEC text) and parse into canonical Chart.
 */
export function parseChartText(text: string): Chart {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  let chart: Chart;

  if (trimmed.startsWith('{')) {
    const json = JSON.parse(trimmed) as Record<string, unknown>;
    if ('BPMList' in json || 'META' in json) {
      chart = parseRpeChart(json);
    } else if ('formatVersion' in json || 'judgeLineList' in json) {
      chart = parsePgsChart(json);
    } else {
      throw new Error('Unrecognized JSON chart structure (neither RPE nor PGS).');
    }
  } else {
    chart = parsePecChart(trimmed);
  }

  computeMultiHitHighlights(chart);
  return chart;
}

export { parseRpeChart } from './rpe.ts';
export { parsePgsChart } from './pgs.ts';
export { parsePecChart } from './pec.ts';
export { parseExtraJson } from './extra.ts';
