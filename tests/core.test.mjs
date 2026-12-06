import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// Node 22+ supports TypeScript stripping, or we can run via Vite/tsx.
// Let's import directly from compiled/TS source — we'll run with `node --experimental-strip-types` or verify Node version.
import { BpmList } from '../src/core/bpm.ts';
import { evalCubicBezier, evalEasing, evalEasingId } from '../src/core/easing.ts';
import { SpeedTimeline } from '../src/core/speed.ts';
import { evalControlCurve, evalNumberTrack, evalTextTrack } from '../src/core/anim.ts';
import { parseChartText } from '../src/parsers/index.ts';
import { loadChartArchive } from '../src/parsers/archive.ts';

test('Easing functions: boundaries and cubic-bezier accuracy', () => {
  for (let id = 1; id <= 29; id++) {
    assert.equal(evalEasingId(id, 0), 0, `easing ${id} at 0`);
    assert.equal(evalEasingId(id, 1), 1, `easing ${id} at 1`);
    const mid = evalEasingId(id, 0.5);
    assert.ok(Number.isFinite(mid), `easing ${id} at 0.5 is finite`);
  }
  assert.ok(Math.abs(evalCubicBezier(0.25, 0.1, 0.25, 1.0, 0.5) - 0.8024) < 0.01);
  // Windowed easingLeft/easingRight
  const w = evalEasing({ type: 4, left: 0.2, right: 0.8 }, 0.5);
  assert.ok(w > 0 && w < 1);
});

test('BpmList: exact float64 multi-BPM beat <-> seconds conversion', () => {
  const bpm = new BpmList([
    { beat: 0, bpm: 120 }, // 0..4 beats = 2.0s
    { beat: 4, bpm: 240 }, // 4..8 beats = 1.0s (total 3.0s)
  ]);
  assert.ok(Math.abs(bpm.beatToSeconds(0) - 0) < 1e-12);
  assert.ok(Math.abs(bpm.beatToSeconds(4) - 2.0) < 1e-12);
  assert.ok(Math.abs(bpm.beatToSeconds(8) - 3.0) < 1e-12);
  assert.ok(Math.abs(bpm.secondsToBeat(2.5) - 6.0) < 1e-12);
  // Sub-1/64 beat precision (no quantization!)
  const b64 = 4 + 1 / 64;
  const t64 = bpm.beatToSeconds(b64);
  assert.ok(Math.abs(bpm.secondsToBeat(t64) - b64) < 1e-12);
});

test('SpeedTimeline: exact float64 integral with 1/64-beat 9999 teleport and negative speed', () => {
  const dt = 1 / 256; // ultra-short teleport pulse
  const tl = new SpeedTimeline([
    [
      { startTime: 0, endTime: 10, start: 10, end: 10 },
      { startTime: 10, endTime: 10 + dt, start: 9999, end: 9999 },
      { startTime: 10 + dt, endTime: 20, start: -5, end: -5 },
    ],
  ]);

  const h10 = tl.heightAt(10);
  const hAfter = tl.heightAt(10 + dt);
  assert.ok(Math.abs(h10 - 100) < 1e-9);
  assert.ok(Math.abs(hAfter - (100 + 9999 * dt)) < 1e-6, '1/256s 9999 teleport must NOT be quantized away');
  assert.ok(Math.abs(tl.heightAt(12 + dt) - (hAfter - 10)) < 1e-6, 'negative speed integrates backwards');
});

test('AnimTrack: O(log N) number, %P% text interpolation, and control curves', () => {
  const tr = {
    keyframes: [
      { startTime: 0, endTime: 2, start: 0, end: 100, easing: { type: 1 } },
      { startTime: 4, endTime: 6, start: 100, end: 200, easing: { type: 1 } },
    ],
    defaultValue: 0,
  };
  assert.equal(evalNumberTrack(tr, 1), 50);
  assert.equal(evalNumberTrack(tr, 3), 100);
  assert.equal(evalNumberTrack(tr, 5), 150);

  const txt = {
    keyframes: [{ startTime: 0, endTime: 1, start: '%P%0', end: '%P%100', easing: { type: 1 } }],
    defaultValue: '',
  };
  assert.equal(evalTextTrack(txt, 0.5), '50');

  const ctrl = [
    { x: 0, value: 0, easing: { type: 1 } },
    { x: 10, value: 1, easing: { type: 1 } },
  ];
  assert.equal(evalControlCurve(ctrl, 5, 1), 0.5);
});

test('Parsers: synthetic RPE, PGS v3, and PEC charts', () => {
  const rpe = parseChartText(
    JSON.stringify({
      META: { name: 'RPE Test', offset: 50, level: 'IN Lv.15' },
      BPMList: [{ startTime: [0, 0, 1], bpm: 150 }],
      judgeLineList: [
        {
          Name: 'Main',
          father: -1,
          eventLayers: [
            {
              moveXEvents: [{ startTime: [0, 0, 1], endTime: [4, 0, 1], start: 0, end: 675, easingType: 1 }],
              speedEvents: [{ startTime: [0, 0, 1], endTime: [8, 0, 1], start: 10, end: 10 }],
            },
          ],
          notes: [
            { type: 1, startTime: [1, 0, 1], endTime: [1, 0, 1], positionX: 0, above: 1, isFake: 0 },
            { type: 2, startTime: [1, 0, 1], endTime: [3, 0, 1], positionX: 100, above: 1, isFake: 0 },
          ],
        },
      ],
    }),
  );
  assert.equal(rpe.format, 'rpe');
  assert.equal(rpe.noteCount, 2);
  assert.equal(rpe.lines[0].notes[0].highlight, true, 'simultaneous notes highlighted');
  assert.equal(rpe.lines[0].notes[1].highlight, true);

  const pgs = parseChartText(
    JSON.stringify({
      formatVersion: 3,
      offset: 0.1,
      judgeLineList: [
        {
          bpm: 120,
          speedEvents: [{ startTime: 0, endTime: 100000, value: 1.0 }],
          notesAbove: [{ type: 1, time: 32, positionX: 0, holdTime: 0, speed: 1, floorPosition: 1.875 }],
          notesBelow: [],
          judgeLineMoveEvents: [{ startTime: 0, endTime: 100, start: 0.5, end: 0.5, start2: 0.2, end2: 0.2 }],
          judgeLineRotateEvents: [],
          judgeLineDisappearEvents: [],
        },
      ],
    }),
  );
  assert.equal(pgs.format, 'pgs');
  assert.equal(pgs.noteCount, 1);

  const pec = parseChartText('150\nbp 0 120\ncv 0 0 10\nn1 0 2 0 1 0\n');
  assert.equal(pec.format, 'pec');
  assert.equal(pec.noteCount, 1);
});

// Optional integration benchmarks against local reference charts if present on disk
const REAL_CHARTS = [
  { name: '甜甜饕餮糖糖.pez', path: 'G:\\tw-codes\\twphigros\\参考\\甜甜饕餮糖糖.pez' },
  { name: 'enchanted love.pez', path: 'G:\\tw-codes\\twphigros\\参考\\enchanted love.pez' },
  { name: 'IF = Infinity-53239.pez', path: 'G:\\h5-project\\phiplay\\参考\\IF = Infinity-53239.pez' },
  { name: 'LeaveAllBehind_rider_AT.zip', path: 'G:\\tw-codes\\twphigros\\参考\\LeaveAllBehind_rider_AT.zip' },
  { name: 'bloom（完整shader版本）.pez', path: 'G:\\tw-codes\\twphigros\\bloom（完整shader版本）.pez' },
  { name: '_test-noise-03-ハテ.rNFrums-AT-areas14355.pez', path: 'G:\\tw-codes\\twphigros\\_test-noise-03-ハテ.rNFrums-AT-areas14355.pez' },
  { name: 'SYSTEM REBOOTING(BlockArea).pez', path: 'G:\\tw-codes\\twphigros\\参考\\SYSTEM REBOOTING(BlockArea).pez' },
  { name: 'BadApple_rpen_blockarea.zip', path: 'I:\\Downloads\\BadApple_rpen_blockarea.zip' },
];

for (const item of REAL_CHARTS) {
  test(`Real chart parse benchmark: ${item.name}`, async (t) => {
    if (!fs.existsSync(item.path)) {
      t.skip(`Local chart not found: ${item.path}`);
      return;
    }
    const buf = fs.readFileSync(item.path);
    const t0 = performance.now();
    const archive = await loadChartArchive(buf);
    const ms = performance.now() - t0;
    assert.ok(archive.chart.lines.length > 0, 'parsed lines > 0');
    assert.ok(
      archive.chart.noteCount > 0 || archive.chart.noiseAreas.length > 0,
      'parsed notes or noiseAreas > 0',
    );
    assert.ok(ms < 4000, `parse should be fast (no O(N^2) father baking!), took ${ms.toFixed(1)}ms`);
    console.log(
      `  [PASS] ${item.name}: format=${archive.chart.format}, lines=${archive.chart.lines.length}, notes=${archive.chart.noteCount}, noise=${archive.chart.noiseAreas.length}, effects=${archive.chart.effects.length}, videos=${archive.chart.videos.length}, parse=${ms.toFixed(1)}ms`,
    );
  });
}
