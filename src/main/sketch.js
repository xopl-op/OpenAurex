'use strict';

/**
 * OpenAurex sketch skill.
 *
 * A small, deterministic drawing engine for commands like
 *   “打开画图画个鸭子” / “在画图里画一只猫”
 *
 * The model-backed desktop engine is good at clicking through UI, but asking a
 * vision model to place dozens of blind mouse drags produces scribbles. For the
 * common “画个 X” requests we instead keep a hand-authored vector library and
 * replay it with real mouse strokes, which is reliable and looks intentional.
 *
 * Everything here is a pure function except `runSketch`, so the parser, the
 * geometry and the generated Windows script are all unit-testable.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

/* -------------------------------------------------------------------------- *
 * Vector shapes (0..100 design space, y grows downward)
 * -------------------------------------------------------------------------- */

function ellipse(cx, cy, rx, ry, from = 0, to = 360, steps = 56) {
  const pts = [];
  const rad = (d) => (d * Math.PI) / 180;
  for (let i = 0; i <= steps; i += 1) {
    const a = rad(from + ((to - from) * i) / steps);
    pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return pts;
}

function polar(cx, cy, r, deg) {
  const a = (deg * Math.PI) / 180;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}

/** 4-point star polygon. */
function starPoints(cx, cy, outer, inner, spikes = 5) {
  const pts = [];
  for (let i = 0; i < spikes * 2; i += 1) {
    const r = i % 2 === 0 ? outer : inner;
    pts.push(polar(cx, cy, r, -90 + (i * 180) / spikes));
  }
  pts.push(pts[0]);
  return pts;
}

/** Heart outline from the classic parametric curve. */
function heartPoints(cx, cy, scale) {
  const pts = [];
  for (let i = 0; i <= 60; i += 1) {
    const t = (i / 60) * Math.PI * 2;
    const x = 16 * Math.sin(t) ** 3;
    const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
    pts.push([cx + x * scale, cy - y * scale]);
  }
  return pts;
}

const SHAPES = {
  duck: {
    label: '一只鸭子',
    aliases: ['鸭子', '小鸭', '小鸭子', '鸭', '黄鸭', 'duck'],
    strokes: () => [
      ellipse(45, 64, 30, 19, 0, 360, 60), // body
      ellipse(72, 37, 14, 14, 0, 360, 44), // head
      [[86, 33], [98, 37], [86, 41], [86, 33]], // beak
      ellipse(76, 32, 2.2, 2.2, 0, 360, 14), // eye
      ellipse(45, 63, 16, 10, 200, 340, 26), // wing
      [[40, 82], [37, 94]], // leg
      [[37, 94], [30, 94]], // foot
      [[54, 82], [57, 94]],
      [[57, 94], [64, 94]]
    ]
  },
  cat: {
    label: '一只猫',
    aliases: ['猫', '小猫', '猫咪', 'cat'],
    strokes: () => [
      ellipse(50, 42, 24, 21, 0, 360, 52), // head
      [[33, 27], [28, 8], [45, 21]], // ear
      [[67, 27], [72, 8], [55, 21]],
      ellipse(40, 40, 3, 4, 0, 360, 16), // eyes
      ellipse(60, 40, 3, 4, 0, 360, 16),
      [[50, 47], [46, 51], [54, 51], [50, 47]], // nose
      [[50, 51], [46, 56], [42, 54]], // mouth
      [[50, 51], [54, 56], [58, 54]],
      [[36, 47], [20, 44]], // whiskers
      [[36, 51], [20, 54]],
      [[64, 47], [80, 44]],
      [[64, 51], [80, 54]]
    ]
  },
  house: {
    label: '一座房子',
    aliases: ['房子', '小屋', '房屋', '家', 'house'],
    strokes: () => [
      [[10, 50], [50, 14], [90, 50]], // roof
      [[18, 50], [18, 88], [82, 88], [82, 50], [18, 50]], // walls
      [[42, 88], [42, 62], [58, 62], [58, 88]], // door
      [[64, 58], [78, 58], [78, 72], [64, 72], [64, 58]] // window
    ]
  },
  dog: {
    label: '一只小狗',
    aliases: ['狗', '小狗', '狗狗', '犬', 'dog'],
    strokes: () => [
      ellipse(50, 42, 22, 20, 0, 360, 52), // head
      [[31, 28], [20, 40], [27, 52], [34, 40]], // ears
      [[69, 28], [80, 40], [73, 52], [66, 40]],
      ellipse(41, 40, 2.4, 2.6, 0, 360, 14), // eyes
      ellipse(59, 40, 2.4, 2.6, 0, 360, 14),
      ellipse(50, 50, 6, 4.2, 0, 360, 22), // nose
      [[50, 54], [50, 58]],
      [[50, 58], [44, 62]],
      [[50, 58], [56, 62]],
      ellipse(50, 66, 4, 5, 0, 360, 18) // tongue
    ]
  },
  star: {
    label: '一颗星星',
    aliases: ['星星', '五角星', '星', 'star'],
    strokes: () => [starPoints(50, 50, 40, 16, 5)]
  },
  heart: {
    label: '一颗爱心',
    aliases: ['爱心', '心', '红心', 'heart'],
    strokes: () => [heartPoints(50, 46, 1.55)]
  },
  flower: {
    label: '一朵花',
    aliases: ['花', '小花', '花朵', 'flower'],
    strokes: () => {
      const strokes = [];
      for (let k = 0; k < 5; k += 1) {
        const a = -90 + k * 72;
        const [cx, cy] = polar(50, 34, 13, a);
        strokes.push(ellipse(cx, cy, 8.5, 8.5, 0, 360, 26));
      }
      strokes.push(ellipse(50, 34, 7, 7, 0, 360, 22)); // centre
      strokes.push([[50, 42], [50, 92]]); // stem
      strokes.push([[50, 70], [63, 63], [67, 74], [50, 74]]); // leaf
      return strokes;
    }
  },
  tree: {
    label: '一棵树',
    aliases: ['树', '大树', '小树', 'tree'],
    strokes: () => [
      ellipse(50, 36, 26, 24, 0, 360, 56), // canopy
      [[44, 58], [44, 92]],
      [[56, 58], [56, 92]],
      [[38, 92], [62, 92]]
    ]
  },
  sun: {
    label: '一个太阳',
    aliases: ['太阳', 'sun'],
    strokes: () => {
      const strokes = [ellipse(50, 50, 16, 16, 0, 360, 44)];
      for (let k = 0; k < 8; k += 1) {
        const a = k * 45;
        strokes.push([polar(50, 50, 23, a), polar(50, 50, 33, a)]);
      }
      return strokes;
    }
  },
  fish: {
    label: '一条鱼',
    aliases: ['鱼', '小鱼', 'fish'],
    strokes: () => [
      ellipse(46, 50, 26, 15, 0, 360, 50), // body
      [[72, 50], [93, 36], [93, 64], [72, 50]], // tail
      ellipse(34, 45, 2.2, 2.2, 0, 360, 14), // eye
      ellipse(48, 50, 2, 8, 200, 160, 18) // gill
    ]
  },
  car: {
    label: '一辆车',
    aliases: ['车', '汽车', '小车', 'car'],
    strokes: () => [
      [[10, 68], [10, 52], [26, 52], [34, 36], [66, 36], [74, 52], [90, 52], [90, 68], [10, 68]],
      ellipse(30, 70, 8, 8, 0, 360, 28), // wheels
      ellipse(70, 70, 8, 8, 0, 360, 28),
      [[36, 40], [30, 52], [44, 52], [44, 40], [36, 40]] // window
    ]
  },
  snowman: {
    label: '一个雪人',
    aliases: ['雪人', 'snowman'],
    strokes: () => [
      ellipse(50, 62, 22, 22, 0, 360, 52), // body
      ellipse(50, 30, 14, 14, 0, 360, 40), // head
      ellipse(45, 28, 1.8, 1.8, 0, 360, 12), // eyes
      ellipse(55, 28, 1.8, 1.8, 0, 360, 12),
      [[50, 32], [61, 35], [50, 37]], // nose
      [[40, 18], [60, 18], [58, 9], [42, 9], [40, 18]], // hat
      [[36, 18], [64, 18]],
      [[50, 52], [50.5, 53]], // buttons
      [[50, 64], [50.5, 65]]
    ]
  },
  smile: {
    label: '一个笑脸',
    aliases: ['笑脸', '笑', '表情', 'smile'],
    strokes: () => [
      ellipse(50, 50, 34, 34, 0, 360, 56), // face
      ellipse(38, 42, 2.6, 2.6, 0, 360, 12), // eyes
      ellipse(62, 42, 2.6, 2.6, 0, 360, 12),
      ellipse(50, 54, 18, 14, 20, 160, 24) // mouth
    ]
  },
  moon: {
    label: '一个月亮',
    aliases: ['月亮', '月牙', 'moon'],
    strokes: () => [
      ellipse(54, 50, 28, 28, 70, 290, 40),
      ellipse(66, 50, 22, 22, 74, 286, 34)
    ]
  },
  rainbow: {
    label: '一道彩虹',
    aliases: ['彩虹', 'rainbow'],
    strokes: () => [
      ellipse(50, 76, 38, 38, 180, 360, 44),
      ellipse(50, 76, 28, 28, 180, 360, 36),
      ellipse(50, 76, 18, 18, 180, 360, 28),
      [[10, 78], [90, 78]]
    ]
  },
  circle: {
    label: '一个圆',
    aliases: ['圆', '圆形', '圆圈', 'circle'],
    strokes: () => [ellipse(50, 50, 34, 34, 0, 360, 60)]
  },
  square: {
    label: '一个方块',
    aliases: ['方', '方块', '正方形', '方形', 'square'],
    strokes: () => [[[18, 18], [82, 18], [82, 82], [18, 82], [18, 18]]]
  },
  triangle: {
    label: '一个三角形',
    aliases: ['三角', '三角形', 'triangle'],
    strokes: () => [[[50, 14], [86, 84], [14, 84], [50, 14]]]
  }
};

/* -------------------------------------------------------------------------- *
 * Command parsing
 * -------------------------------------------------------------------------- */

const OPEN_PAINT_RE = /(?:打开|启动|开|运行)\s*(?:一下)?\s*(?:画图|画板|小画家|paint)(?:程序|软件|应用|工具)?/i;
const PAINT_RE = /(?:画图|画板|小画家|paint)/i;
const DRAW_RE = /(?:画|绘制|涂鸦|描绘|绘)(?:一下|一个|一只|一张|一幅|一条|一座|一朵|一棵|一辆|一头|一颗|个|只|张|幅|条|座|朵|棵|辆|头|颗)?\s*([^\s，。,.!！?？]+)/;

/** Strip filler words that wrap the object in a spoken command. */
function cleanTarget(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^(?:一|这|那)?(?:下|个|只|张|幅|条|座|朵|棵|辆|头|颗)/, '');
  s = s.replace(/[。.!！?？,，\s]+$/g, '');
  s = s.replace(/(?:出来|看看|吧|呀|啊|哦|嘛|呢)$/, '');
  s = s.replace(/^(?:一|这|那)?(?:下|个|只|张|幅|条|座|朵|棵|辆|头|颗)/, '');
  return s.trim();
}

function findShape(target) {
  const t = String(target || '').toLowerCase().trim();
  if (!t) return null;
  for (const [key, shape] of Object.entries(SHAPES)) {
    if (shape.aliases.some((a) => t === a.toLowerCase() || t.includes(a.toLowerCase()))) return key;
  }
  return null;
}

/**
 * Understand a drawing request.
 *
 * @returns {null | {kind:'open'} | {kind:'draw', shape:string, label:string, target:string}}
 */
function parseSketchCommand(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return null;

  const mentionsPaint = PAINT_RE.test(raw);
  // Drop the "打开画图…" clause and the paint noun so only the object is left.
  let rest = raw.replace(OPEN_PAINT_RE, ' ');
  rest = rest.replace(new RegExp(PAINT_RE.source, 'gi'), ' ');
  rest = rest.replace(/(?:在|用)?\s*(?:里面|里|中|上)?\s*画(?:一下)?\s*$/, ' ');
  rest = rest.replace(/\s+/g, ' ').trim();

  if (mentionsPaint && !rest) return { kind: 'open' };

  const m = rest.match(DRAW_RE) || raw.match(DRAW_RE);
  if (!m) {
    // "打开画图，然后…" with no recognisable object still means: open Paint.
    if (mentionsPaint && /^(?:打开|启动|开|运行)?/.test(raw) && !/(?:画|绘|涂鸦)/.test(raw.replace(PAINT_RE, ''))) {
      return { kind: 'open' };
    }
    return null;
  }

  const target = cleanTarget(m[1]);
  const shapeKey = findShape(target);
  if (!shapeKey) return null;

  return { kind: 'draw', shape: shapeKey, label: SHAPES[shapeKey].label, target };
}

/* -------------------------------------------------------------------------- *
 * Stroke geometry
 * -------------------------------------------------------------------------- */

/** Resample a polyline so every segment is about `step` units long. */
function resample(points, step = 1.6) {
  if (!Array.isArray(points) || points.length < 2) return points ? points.slice() : [];
  const out = [[points[0][0], points[0][1]]];
  let carry = 0;
  for (let i = 1; i < points.length; i += 1) {
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    let t = step - carry;
    while (t <= len) {
      out.push([x0 + (dx * t) / len, y0 + (dy * t) / len]);
      t += step;
    }
    carry = len - (t - step);
  }
  const last = points[points.length - 1];
  const tail = out[out.length - 1];
  if (Math.hypot(last[0] - tail[0], last[1] - tail[1]) > step * 0.45) out.push([last[0], last[1]]);
  return out;
}

/**
 * Build normalised strokes (0..1) for a shape.
 * @returns {{label:string, strokes:number[][][]}}
 */
function buildStrokes(shapeKey, options = {}) {
  const shape = SHAPES[shapeKey];
  if (!shape) return { label: '', strokes: [] };
  const step = options.step || 1.6;
  const strokes = shape.strokes().map((pts) => resample(pts, step).map(([x, y]) => [x / 100, y / 100]));
  return { label: shape.label, strokes };
}

function listShapes() {
  return Object.keys(SHAPES).map((key) => ({ key, label: SHAPES[key].label, aliases: SHAPES[key].aliases }));
}

/* -------------------------------------------------------------------------- *
 * Windows mouse injection
 * -------------------------------------------------------------------------- */

/**
 * Build the PowerShell script that:
 *   1. finds or launches Paint,
 *   2. maximises and focuses it,
 *   3. paints the strokes with real left-button drags,
 *   4. prints DRAW_OK (or an error token) and exits.
 *
 * Pure string builder so it can be unit-tested without running anything.
 */
function buildSketchScript(strokes, options = {}) {
  const rawDelay = options.pointDelay == null ? 7 : Number(options.pointDelay);
  const delay = Math.max(1, Math.round(Number.isFinite(rawDelay) ? rawDelay : 7));
  const passes = options.passes || [[0, 0], [1, 1]];
  const flat = [];
  const lens = [];
  for (const stroke of strokes) {
    if (!Array.isArray(stroke) || stroke.length === 0) continue;
    lens.push(stroke.length);
    for (const p of stroke) {
      flat.push(Number(p[0].toFixed(4)), Number(p[1].toFixed(4)));
    }
  }
  const passLines = passes
    .map(([ox, oy]) => `  Invoke-Strokes ${ox} ${oy}`)
    .join('\n');

  return `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OASketch {
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
}
'@

$points = @(${flat.join(',')})
$lengths = @(${lens.join(',')})
$delay = ${delay}

$hwnd = [IntPtr]::Zero
for ($i = 0; $i -lt 24 -and $hwnd -eq [IntPtr]::Zero; $i++) {
  $hwnd = [OASketch]::FindWindow('MSPaintApp', $null)
  if ($hwnd -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 200 }
}
if ($hwnd -eq [IntPtr]::Zero) {
  try { Start-Process 'mspaint.exe' | Out-Null } catch { Write-Output 'NO_PAINT'; exit 2 }
  for ($i = 0; $i -lt 60 -and $hwnd -eq [IntPtr]::Zero; $i++) {
    Start-Sleep -Milliseconds 250
    $hwnd = [OASketch]::FindWindow('MSPaintApp', $null)
  }
}
if ($hwnd -eq [IntPtr]::Zero) { Write-Output 'NO_PAINT'; exit 2 }

[void][OASketch]::ShowWindow($hwnd, 3)
Start-Sleep -Milliseconds 700
[void][OASketch]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 500

$rect = New-Object OASketch+RECT
[void][OASketch]::GetClientRect($hwnd, [ref]$rect)
$org = New-Object OASketch+POINT
[void][OASketch]::ClientToScreen($hwnd, [ref]$org)
$cw = $rect.R - $rect.L
$ch = $rect.B - $rect.T
$top = $org.Y + 215
$availH = $ch - 270
if ($availH -lt 220) { $availH = [Math]::Max(200, $ch - 200) }
$size = [Math]::Min(560, [Math]::Min($cw - 320, $availH))
if ($size -lt 200) { $size = [Math]::Max(160, [Math]::Min($cw - 60, $availH)) }
$x0 = $org.X + [int](($cw - $size) / 2)
$y0 = $top + [int](($availH - $size) / 2)
if ($y0 + $size -gt $org.Y + $ch - 12) { $y0 = $org.Y + $ch - 12 - $size }

function Invoke-Strokes([int]$offX, [int]$offY) {
  $idx = 0
  foreach ($len in $lengths) {
    if ($len -lt 1) { continue }
    $sx = $x0 + [int]($points[$idx * 2] * $size) + $offX
    $sy = $y0 + [int]($points[$idx * 2 + 1] * $size) + $offY
    [void][OASketch]::SetCursorPos($sx, $sy)
    Start-Sleep -Milliseconds 60
    [OASketch]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    for ($k = 1; $k -lt $len; $k++) {
      $px = $x0 + [int]($points[($idx + $k) * 2] * $size) + $offX
      $py = $y0 + [int]($points[($idx + $k) * 2 + 1] * $size) + $offY
      [void][OASketch]::SetCursorPos($px, $py)
      Start-Sleep -Milliseconds $delay
    }
    [OASketch]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 70
    $idx += $len
  }
}

${passLines}

Write-Output 'DRAW_OK'
exit 0
`;
}

/**
 * Replay the strokes on the real desktop. Returns a plain result object and
 * never throws.
 */
function runSketch(strokes, options = {}) {
  return new Promise((resolve) => {
    let file = null;
    try {
      const script = buildSketchScript(strokes, options);
      const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      file = path.join(os.tmpdir(), `openaurex-sketch-${stamp}.ps1`);
      fs.writeFileSync(file, script, 'utf8');
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let out = '';
      const collect = (chunk) => {
        out += chunk.toString('utf8');
        if (out.length > 4000) out = out.slice(-4000);
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }, 120000);
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, error: err.message, output: out.trim() });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const ok = code === 0 && /DRAW_OK/.test(out);
        resolve({
          ok,
          code,
          error: ok ? '' : /NO_PAINT/.test(out) ? '没有找到画图窗口' : out.trim().slice(0, 200) || `退出码 ${code}`,
          output: out.trim()
        });
      });
    } catch (err) {
      resolve({ ok: false, error: err.message, output: '' });
    } finally {
      if (file) {
        // Clean up on the next tick so the child can still read it.
        setTimeout(() => {
          try {
            fs.unlinkSync(file);
          } catch {
            /* ignore */
          }
        }, 2000);
      }
    }
  });
}

module.exports = {
  SHAPES,
  parseSketchCommand,
  findShape,
  cleanTarget,
  buildStrokes,
  listShapes,
  resample,
  buildSketchScript,
  runSketch
};
