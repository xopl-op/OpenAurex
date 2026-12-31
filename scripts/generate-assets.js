'use strict';

/**
 * Generates the OpenAurex brand raster assets with Electron itself:
 *   assets/icon.png (256), assets/openaurex.ico (multi-size), assets/tray.png,
 *   assets/tray@2x.png, assets/logo.svg, assets/tray.svg
 *
 * The ICO carries every size Windows asks for (16/24/32/48/64/128/256) and each
 * one is rendered straight from vector at that exact size, with a heavier ring
 * at tiny sizes — that is what keeps the mark crisp on the desktop and taskbar
 * instead of turning into a grey smudge.
 *
 * `openaurex.ico` is the icon the Windows desktop shortcut points at; it has
 * its own name so the shell icon cache cannot serve a stale picture.
 *
 * The artwork comes from `scripts/logo-mark.js`, the same module that feeds
 * the in-app SVG symbols, so the tray icon and the app icon can never drift
 * away from the logo shown in the interface.
 *
 * Run with:  npm run assets   (i.e. electron scripts/generate-assets.js)
 */

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ASSETS = path.join(ROOT, 'assets');
const mark = require('./logo-mark.js');

const STAR = mark.STAR_PATH;
const RING = mark.RING_PATH;

/** Sizes that go into the Windows icon, each drawn natively from vector. */
const ICO_SIZES = [
  { size: 16, variant: 'tiny' },
  { size: 24, variant: 'bold' },
  { size: 32, variant: 'bold' },
  { size: 48, variant: 'normal' },
  { size: 64, variant: 'normal' },
  { size: 128, variant: 'normal' },
  { size: 256, variant: 'normal' }
];

/**
 * The app icon: the silver beacon on a deep, softly lit squircle.
 * `tiny` drops the ring and lets the star breathe; `bold` thickens the ring so
 * it survives at 24–32 px.
 */
function iconSvg(size, variant = 'normal') {
  const tiny = variant === 'tiny';
  const bold = variant === 'bold';
  const ringWidth = tiny ? 0 : bold ? 0.55 : mark.RING_WIDTH;
  const inset = tiny ? 0 : bold ? 6 : 12.8;
  const scale = (256 - inset * 2) / 24;
  const rx = tiny ? 70 : 62;
  const tileInset = tiny ? 4 : 14;
  const tileSize = 256 - tileInset * 2;
  const ringMarkup = tiny
    ? ''
    : `<path d="${RING}" fill="none" stroke="url(#mark)" stroke-width="${ringWidth}"/>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="${size}" height="${size}">
  <defs>
    <linearGradient id="tile" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1a1d27"/>
      <stop offset="0.55" stop-color="#0a0b11"/>
      <stop offset="1" stop-color="#030407"/>
    </linearGradient>
    ${mark.gradientMarkup('mark', mark.SILVER)}
  </defs>
  <rect x="${tileInset}" y="${tileInset}" width="${tileSize}" height="${tileSize}" rx="${rx}" fill="url(#tile)"/>
  <g transform="translate(${inset} ${inset}) scale(${scale})">
    <path d="${STAR}" fill="url(#mark)"/>
    ${ringMarkup}
  </g>
</svg>`;
}

/**
 * The tray glyph: the same beacon, silver on transparency, sized so the ring
 * still reads on a 32 px tray slot.
 */
const TRAY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <defs>
    ${mark.gradientMarkup('trayMark', mark.SILVER)}
  </defs>
  <g transform="translate(1.6 1.6) scale(2.533)">
    <path d="${STAR}" fill="url(#trayMark)"/>
    <path d="${RING}" fill="none" stroke="url(#trayMark)" stroke-width="${mark.RING_WIDTH_BOLD}"/>
  </g>
</svg>`;

function sheetHtml() {
  const cells = [];
  let x = 0;
  for (const item of ICO_SIZES) {
    cells.push(
      `<div class="cell" style="left:${x}px;width:${item.size}px;height:${item.size}px">${iconSvg(item.size, item.variant)}</div>`
    );
    x += item.size;
  }
  const trayX = x;
  const width = x + 64;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;width:${width}px;height:256px;background:transparent;overflow:hidden}
    .cell{position:absolute;top:0;overflow:hidden}
    .cell svg{display:block;width:100%;height:100%}
  </style></head><body>${cells.join('')}
    <div class="cell" style="left:${trayX}px;width:64px;height:64px">${TRAY_SVG}</div>
  </body></html>`;
}

function captureSheet() {
  return new Promise((resolve, reject) => {
    const width = ICO_SIZES.reduce((n, i) => n + i.size, 0) + 64;
    const win = new BrowserWindow({
      width,
      height: 256,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      hasShadow: false,
      webPreferences: { offscreen: true, backgroundThrottling: false }
    });
    const tmpFile = path.join(os.tmpdir(), `openaurex-asset-sheet-${Date.now()}-${Math.random().toString(36).slice(2)}.html`);
    fs.writeFileSync(tmpFile, sheetHtml(), 'utf8');
    const timer = setTimeout(() => reject(new Error('capture timed out')), 15000);
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage({ x: 0, y: 0, width, height: 256 });
          clearTimeout(timer);
          win.destroy();
          try {
            fs.unlinkSync(tmpFile);
          } catch {
            /* ignore */
          }
          resolve(img);
        } catch (err) {
          clearTimeout(timer);
          win.destroy();
          reject(err);
        }
      }, 550);
    });
    win.loadFile(tmpFile).catch((err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** Builds a multi-resolution Windows .ico from rendered PNG buffers. */
function buildIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  const dir = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;
  entries.forEach((entry, i) => {
    const p = i * 16;
    const dim = entry.size >= 256 ? 0 : entry.size;
    dir.writeUInt8(dim, p);
    dir.writeUInt8(dim, p + 1);
    dir.writeUInt8(0, p + 2);
    dir.writeUInt8(0, p + 3);
    dir.writeUInt16LE(1, p + 4);
    dir.writeUInt16LE(32, p + 6);
    dir.writeUInt32LE(entry.png.length, p + 8);
    dir.writeUInt32LE(offset, p + 12);
    offset += entry.png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

app.whenReady().then(async () => {
  fs.mkdirSync(ASSETS, { recursive: true });
  const sheet = await captureSheet();
  let x = 0;
  const entries = [];
  let iconPng = null;
  for (const item of ICO_SIZES) {
    const crop = sheet.crop({ x, y: 0, width: item.size, height: item.size });
    const png = crop.toPNG();
    if (!png || png.length < 100) throw new Error(`empty crop at ${item.size}px`);
    entries.push({ size: item.size, png });
    if (item.size === 256) iconPng = png;
    x += item.size;
  }
  if (!iconPng) throw new Error('missing 256px icon');

  const tray = sheet.crop({ x, y: 0, width: 64, height: 64 });
  fs.writeFileSync(path.join(ASSETS, 'icon.png'), iconPng);
  fs.writeFileSync(path.join(ASSETS, 'openaurex.ico'), buildIco(entries));
  fs.writeFileSync(path.join(ASSETS, 'tray.png'), tray.resize({ width: 32, height: 32, quality: 'best' }).toPNG());
  fs.writeFileSync(path.join(ASSETS, 'tray@2x.png'), tray.resize({ width: 64, height: 64, quality: 'best' }).toPNG());
  fs.writeFileSync(path.join(ASSETS, 'logo.svg'), mark.standaloneSvg({ size: 256 }), 'utf8');
  fs.writeFileSync(path.join(ASSETS, 'tray.svg'), TRAY_SVG, 'utf8');
  console.log('ASSETS_OK', {
    iconPng: iconPng.length,
    ico: fs.statSync(path.join(ASSETS, 'openaurex.ico')).size,
    icoSizes: entries.map((e) => e.size).join(','),
    tray: fs.statSync(path.join(ASSETS, 'tray.png')).size
  });
  app.quit();
}).catch((err) => {
  console.error('ASSET_GENERATION_FAILED', err);
  app.exit(1);
});
