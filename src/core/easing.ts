import type { EasingSpec } from './types.ts';

const PI = Math.PI;
const HALF_PI = Math.PI / 2;

/**
 * All 29 standard RPE easing functions (1-indexed; 0 or unknown falls back to linear).
 * Matches Phira / RPE mathematical definitions directly.
 */
export function evalEasingId(id: number, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;

  switch (id | 0) {
    case 1: // Linear
      return t;
    case 2: // OutSine
      return Math.sin(t * HALF_PI);
    case 3: // InSine
      return 1 - Math.cos(t * HALF_PI);
    case 4: // OutQuad
      return 1 - (1 - t) * (1 - t);
    case 5: // InQuad
      return t * t;
    case 6: // InOutSine
      return (1 - Math.cos(PI * t)) * 0.5;
    case 7: // InOutQuad
      return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) * 0.5;
    case 8: // OutCubic
      return 1 - Math.pow(1 - t, 3);
    case 9: // InCubic
      return t * t * t;
    case 10: // OutQuart
      return 1 - Math.pow(1 - t, 4);
    case 11: // InQuart
      return t * t * t * t;
    case 12: // InOutCubic
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) * 0.5;
    case 13: // InOutQuart
      return t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) * 0.5;
    case 14: // OutQuint
      return 1 - Math.pow(1 - t, 5);
    case 15: // InQuint
      return t * t * t * t * t;
    case 16: // OutExpo
      return Math.pow(2, -10 * t) === 0 ? 1 : 1 - Math.pow(2, -10 * t);
    case 17: // InExpo
      return Math.pow(2, 10 * t - 10);
    case 18: // OutCirc
      return Math.sqrt(1 - Math.pow(t - 1, 2));
    case 19: // InCirc
      return 1 - Math.sqrt(1 - t * t);
    case 20: // OutBack
      {
        const c1 = 1.70158;
        const c3 = c1 + 1;
        return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
      }
    case 21: // InBack
      {
        const c1 = 1.70158;
        const c3 = c1 + 1;
        return c3 * t * t * t - c1 * t * t;
      }
    case 22: // InOutCirc
      return t < 0.5
        ? (1 - Math.sqrt(1 - Math.pow(2 * t, 2))) * 0.5
        : (Math.sqrt(1 - Math.pow(-2 * t + 2, 2)) + 1) * 0.5;
    case 23: // InOutBack
      {
        const c1 = 1.70158;
        const c2 = c1 * 1.525;
        return t < 0.5
          ? (Math.pow(2 * t, 2) * ((c2 + 1) * 2 * t - c2)) * 0.5
          : (Math.pow(2 * t - 2, 2) * ((c2 + 1) * (t * 2 - 2) + c2) + 2) * 0.5;
      }
    case 24: // OutElastic
      {
        const c4 = (2 * PI) / 3;
        return Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * c4) + 1;
      }
    case 25: // InElastic
      {
        const c4 = (2 * PI) / 3;
        return -Math.pow(2, 10 * t - 10) * Math.sin((t * 10 - 10.75) * c4);
      }
    case 26: // OutBounce
      return outBounce(t);
    case 27: // InBounce
      return 1 - outBounce(1 - t);
    case 28: // InOutBounce
      return t < 0.5
        ? (1 - outBounce(1 - 2 * t)) * 0.5
        : (1 + outBounce(2 * t - 1)) * 0.5;
    case 29: // InOutElastic
      {
        const c5 = (2 * PI) / 4.5;
        return t < 0.5
          ? -(Math.pow(2, 20 * t - 10) * Math.sin((20 * t - 11.125) * c5)) * 0.5
          : (Math.pow(2, -20 * t + 10) * Math.sin((20 * t - 11.125) * c5)) * 0.5 + 1;
      }
    default:
      return t;
  }
}

function outBounce(t: number): number {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (t < 1 / d1) {
    return n1 * t * t;
  } else if (t < 2 / d1) {
    const u = t - 1.5 / d1;
    return n1 * u * u + 0.75;
  } else if (t < 2.5 / d1) {
    const u = t - 2.25 / d1;
    return n1 * u * u + 0.9375;
  } else {
    const u = t - 2.625 / d1;
    return n1 * u * u + 0.984375;
  }
}

/**
 * Evaluate cubic-bezier(x1, y1, x2, y2) at input x in [0, 1].
 * Uses Newton-Raphson with bisection fallback for guaranteed convergence.
 */
export function evalCubicBezier(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x: number,
): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (x1 === y1 && x2 === y2) return x;

  const ax = 3 * x1 - 3 * x2 + 1;
  const bx = 3 * x2 - 6 * x1;
  const cx = 3 * x1;

  const sampleX = (u: number) => ((ax * u + bx) * u + cx) * u;
  const sampleDX = (u: number) => (3 * ax * u + 2 * bx) * u + cx;

  // Newton-Raphson iterations
  let u = x;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(u) - x;
    if (Math.abs(err) < 1e-7) break;
    const d = sampleDX(u);
    if (Math.abs(d) < 1e-7) break;
    u -= err / d;
  }

  // Fallback bisection if Newton left [0, 1] or did not converge
  if (u < 0 || u > 1 || Math.abs(sampleX(u) - x) > 1e-5) {
    let lo = 0;
    let hi = 1;
    u = x;
    for (let i = 0; i < 18; i++) {
      const mid = (lo + hi) * 0.5;
      const val = sampleX(mid);
      if (Math.abs(val - x) < 1e-7) {
        u = mid;
        break;
      }
      if (val < x) lo = mid;
      else hi = mid;
      u = mid;
    }
  }

  const ay = 3 * y1 - 3 * y2 + 1;
  const by = 3 * y2 - 6 * y1;
  const cy = 3 * y1;
  return ((ay * u + by) * u + cy) * u;
}

/**
 * Evaluate RPE-Next `customEasing.curve.nodes` in O(log N).
 * Supports `mode: 'hold'` (step) and linear interpolation between arbitrary control nodes.
 */
export function evalCustomCurve(
  nodes: readonly { x: number; y: number; mode?: string }[],
  t: number,
): number {
  const n = nodes.length;
  if (n === 0) return t;
  if (t <= nodes[0].x) return nodes[0].y;
  if (t >= nodes[n - 1].x) return nodes[n - 1].y;

  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (nodes[mid].x <= t) lo = mid;
    else hi = mid - 1;
  }
  const cur = nodes[lo];
  if (cur.mode === 'hold' || lo === n - 1) {
    return cur.y;
  }
  const next = nodes[lo + 1];
  const span = next.x - cur.x;
  if (span <= 1e-12) return next.y;
  const u = (t - cur.x) / span;
  return cur.y + (next.y - cur.y) * u;
}

/**
 * Evaluate a full EasingSpec (including customEasing.curve, cubic bezier, and RPE easingLeft/easingRight window).
 */
export function evalEasing(spec: EasingSpec, t: number): number {
  if (spec.curveNodes && spec.curveNodes.length > 0) {
    const clamped = t <= 0 ? 0 : t >= 1 ? 1 : t;
    const u = spec.curveDomain
      ? spec.curveDomain[0] + (spec.curveDomain[1] - spec.curveDomain[0]) * clamped
      : clamped;
    return evalCustomCurve(spec.curveNodes, u);
  }
  if (t <= 0) return 0;
  if (t >= 1) return 1;

  if (spec.bezier) {
    const [x1, y1, x2, y2] = spec.bezier;
    return evalCubicBezier(x1, y1, x2, y2, t);
  }

  const left = spec.left ?? 0;
  const right = spec.right ?? 1;
  if (left === 0 && right === 1) {
    return evalEasingId(spec.type, t);
  }

  const vLeft = evalEasingId(spec.type, left);
  const vRight = evalEasingId(spec.type, right);
  const span = vRight - vLeft;
  if (Math.abs(span) < 1e-12) {
    return t;
  }
  const u = left + (right - left) * t;
  return (evalEasingId(spec.type, u) - vLeft) / span;
}

export const LINEAR_EASING: EasingSpec = { type: 1 };
