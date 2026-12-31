'use strict';

/**
 * OpenAurex brand mark geometry — the single source of truth for the logo.
 *
 * The mark is the project's own "Aurex beacon": a four-pointed star with a
 * soft concave body, wrapped by an open ring that breaks in the lower-right
 * quadrant. It is drawn as flat vector art so it stays razor sharp at every
 * size, from the 16 px tray slot up to the 256 px app icon.
 *
 * The outline was fitted to the reference artwork with `scripts/fit-logo.js`
 * (chamfer fit, ~1.5 px residual on a 2048 px source), so the vector version
 * reproduces the original shape rather than approximating it by eye.
 *
 * The renderer, the app icon and the tray icon are all generated from this
 * module, so they can never drift apart.
 */

/** Outline of the four-pointed star, in a 24x24 viewBox. */
const STAR_PATH =
  'M19.148 12C12.657 12.94 13.194 12.316 12 19.734C11.148 11.839 10.894 12.988 4.863 12' +
  'C10.932 10.868 11.115 12.248 12 4.242C13.117 12.101 12.809 10.867 19.148 12Z';

/** The open ring: three arcs, the lower-right quadrant left empty. */
const RING_ARCS = [
  'M11.162 17.289A5.355 5.355 0 0 1 6.697 12.745',
  'M6.697 11.255A5.355 5.355 0 0 1 11.162 6.711',
  'M12.93 6.726A5.355 5.355 0 0 1 17.303 11.255'
];

const RING_PATH = RING_ARCS.join('');

/** Ring weight of the reference artwork — used for the large app icon. */
const RING_WIDTH = 0.217;

/**
 * Heavier ring for small renderings. The artwork-exact weight is only about
 * half a pixel wide below ~64 px, where the ring would simply disappear.
 */
const RING_WIDTH_BOLD = 0.42;

/** Silver gradient of the reference artwork. */
const SILVER = {
  stops: [
    { offset: 0, color: '#ffffff' },
    { offset: 0.45, color: '#ececf1' },
    { offset: 1, color: '#c9cad4' }
  ],
  x1: 6,
  y1: 4,
  x2: 18,
  y2: 20
};

/** Gemini-style four-stop gradient used across the rest of the product. */
const GRADIENT = {
  stops: [
    { offset: 0, color: '#4d9bff' },
    { offset: 0.36, color: '#8b7dff' },
    { offset: 0.7, color: '#ef6aa5' },
    { offset: 1, color: '#ffb36b' }
  ],
  x1: 3,
  y1: 2.5,
  x2: 21,
  y2: 21
};

function gradientMarkup(id, spec) {
  return (
    `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" ` +
    `x1="${spec.x1}" y1="${spec.y1}" x2="${spec.x2}" y2="${spec.y2}">` +
    spec.stops.map((s) => `<stop offset="${s.offset}" stop-color="${s.color}"/>`).join('') +
    `</linearGradient>`
  );
}

/** The star only — the shape used for the in-app glyph. */
function starPath() {
  return STAR_PATH;
}

/** The open ring — stroked, not filled. */
function ringPath() {
  return RING_PATH;
}

/**
 * Full mark: star + ring, as two drawable pieces so each surface can pick
 * its own colour without duplicating geometry.
 */
function markParts() {
  return { star: STAR_PATH, ring: RING_PATH, ringWidth: RING_WIDTH };
}
/** Standalone SVG document of the mark (used for assets/logo.svg). */
function standaloneSvg({ size = 256, variant = 'silver' } = {}) {
  const spec = variant === 'silver' ? SILVER : GRADIENT;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="${size}" height="${size}">` +
    `<defs>${gradientMarkup('g', spec)}</defs>` +
    `<path d="${STAR_PATH}" fill="url(#g)"/>` +
    `<path d="${RING_PATH}" fill="none" stroke="url(#g)" stroke-width="${RING_WIDTH}"/>` +
    `</svg>`
  );
}

module.exports = {
  STAR_PATH,
  RING_PATH,
  RING_ARCS,
  RING_WIDTH,
  RING_WIDTH_BOLD,
  SILVER,
  GRADIENT,
  starPath,
  ringPath,
  markParts,
  gradientMarkup,
  standaloneSvg
};
