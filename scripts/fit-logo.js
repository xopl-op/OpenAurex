'use strict';

/**
 * Fits vector curves to the reference artwork (logo.jpg) so the mark can be
 * rebuilt as crisp, scalable SVG instead of a raster.
 *
 * Input : oa-geom2.json  { star: [{a,x,y,r}...] }   (2048 px space)
 * Output: oa-fit.json    { starPath, ring, ringPath, errors }
 *
 * The star outline is fitted with one cubic Bezier per quadrant: the spikes
 * are fixed at the measured tips, the control points are optimised to match
 * the extracted boundary (chamfer distance).
 *
 * The ring is an open circle: three arcs with the lower-right quadrant left
 * empty, exactly as in the reference artwork.
 */

const fs = require('node:fs');
const path = require('node:path');

const SRC = process.argv[2] || path.join(process.env.TEMP || '.', 'oa-geom2.json');
const OUT = process.argv[3] || path.join(process.env.TEMP || '.', 'oa-fit.json');

const VIEW = 24;
const SIZE = 2048;
const S = VIEW / SIZE;
const CENTER = VIEW / 2;
const CX = SIZE / 2;
const CY = SIZE / 2;

const geom = JSON.parse(fs.readFileSync(SRC, 'utf8').replace(/^\uFEFF/, ''));
const points = geom.star;

/** Ring arcs measured from the reference (screen degrees, y down). */
const RING_ARCS = [[99, 172], [188, 261], [280, 352]];
const RING_RADIUS = 457;
const RING_WIDTH = 18.5;

const SPIKES = [0, 90, 180, 270];

function pointAt(angle, r) {
  const rad = (angle * Math.PI) / 180;
  return [CX + r * Math.cos(rad), CY + r * Math.sin(rad)];
}

function bezierPoint(p0, p1, p2, p3, t) {
  const u = 1 - t;
  return [
    u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
    u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1]
  ];
}

function chamfer(pts, c1, c2, p0, p3, samples) {
  let total = 0;
  for (const pt of pts) {
    let best = Infinity;
    for (let i = 0; i <= samples; i += 1) {
      const q = bezierPoint(p0, c1, c2, p3, i / samples);
      const d = (q[0] - pt[0]) ** 2 + (q[1] - pt[1]) ** 2;
      if (d < best) best = d;
    }
    total += best;
  }
  return total / pts.length;
}

function refine(p0, p3, pts, init) {
  let c1 = init[0];
  let c2 = init[1];
  let best = chamfer(pts, c1, c2, p0, p3, 200);
  let step = 60;
  for (let iter = 0; iter < 2000; iter += 1) {
    let improved = false;
    for (const [ci, di] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
      for (const dir of [1, -1]) {
        const test = [c1.slice(), c2.slice()];
        test[ci][di] += dir * step;
        const trial = chamfer(pts, test[0], test[1], p0, p3, 200);
        if (trial < best - 1e-9) {
          best = trial;
          c1 = test[0];
          c2 = test[1];
          improved = true;
        }
      }
    }
    if (!improved) {
      step *= 0.5;
      if (step < 0.01) break;
    }
  }
  return { c1, c2, error: Math.sqrt(best) };
}

const byAngle = new Map(points.map((p) => [p.a, p]));

/** Spike tips, taken as the largest radius within one degree of the axis. */
function spikeTip(angle) {
  let best = null;
  let bestR = -1;
  for (const p of points) {
    let diff = Math.abs(p.a - angle);
    if (diff > 180) diff = 360 - diff;
    if (diff <= 1 && p.r > bestR) {
      bestR = p.r;
      best = p;
    }
  }
  return best;
}

const segments = [];
for (let i = 0; i < 4; i += 1) {
  const from = SPIKES[i];
  const to = SPIKES[(i + 1) % 4];
  const tipA = spikeTip(from);
  const tipB = spikeTip(to);

  const pts = [];
  for (let a = from; ; a = (a + 1) % 360) {
    const p = byAngle.get(a);
    if (p) pts.push([p.x, p.y]);
    if (a === to) break;
  }

  const p0 = pointAt(from, tipA.r);
  const p3 = pointAt(to, tipB.r);

  // The concave edge sweeps close to the centre, so the control points start
  // pulled towards the middle and the optimiser refines them from there.
  const pull = (p, t) => [p[0] + (CX - p[0]) * t, p[1] + (CY - p[1]) * t];
  let bestFit = null;
  for (const t of [0.55, 0.62, 0.68, 0.74, 0.8]) {
    const candidate = refine(p0, p3, pts, [pull(p0, t), pull(p3, t)]);
    if (!bestFit || candidate.error < bestFit.error) bestFit = candidate;
  }
  segments.push({ p0, p3, c1: bestFit.c1, c2: bestFit.c2, error: bestFit.error });
}

const f = (v) => Number((v * S).toFixed(3));
const start = segments[0].p0;
let starPath = `M${f(start[0])} ${f(start[1])}`;
for (const seg of segments) {
  starPath += `C${f(seg.c1[0])} ${f(seg.c1[1])} ${f(seg.c2[0])} ${f(seg.c2[1])} ${f(seg.p3[0])} ${f(seg.p3[1])}`;
}
starPath += 'Z';

const ring = {
  radius: Number((RING_RADIUS * S).toFixed(3)),
  width: Number((RING_WIDTH * S).toFixed(3)),
  arcs: RING_ARCS
};

const r = ring.radius;
const ringPath = RING_ARCS.map(([a0, a1]) => {
  const x0 = CENTER + r * Math.cos((a0 * Math.PI) / 180);
  const y0 = CENTER + r * Math.sin((a0 * Math.PI) / 180);
  const x1 = CENTER + r * Math.cos((a1 * Math.PI) / 180);
  const y1 = CENTER + r * Math.sin((a1 * Math.PI) / 180);
  const large = a1 - a0 > 180 ? 1 : 0;
  return `M${Number(x0.toFixed(3))} ${Number(y0.toFixed(3))}A${r} ${r} 0 ${large} 1 ${Number(x1.toFixed(3))} ${Number(y1.toFixed(3))}`;
}).join('');

fs.writeFileSync(OUT, JSON.stringify({ starPath, ring, ringPath, errors: segments.map((s) => s.error) }, null, 2), 'utf8');
console.log('FIT_OK', JSON.stringify({
  errors: segments.map((s) => Number(s.error.toFixed(2))),
  starPath,
  ringPath
}));
