'use strict';

/**
 * Zero-token fast path for the most frequent desktop commands.
 * Only exact, fixed-argument launches are allowed; anything ambiguous falls
 * through to the vision model. No user text is ever passed to a shell.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const OPEN_RE = /^(?:(?:帮我|请|麻烦|能不能|可以|给我)[，,\s]*)*(?:打开一下|启动一下|开一下|运行一下|打开|启动|运行|开)\s*(.+)$/;

const APPS = [
  { names: ['记事本', '便签'], label: '记事本', exe: 'notepad.exe', system: true },
  { names: ['计算器'], label: '计算器', exe: 'calc.exe', system: true },
  { names: ['画图'], label: '画图', exe: 'mspaint.exe', system: true },
  { names: ['任务管理器'], label: '任务管理器', exe: 'Taskmgr.exe', system: true },
  { names: ['文件资源管理器', '资源管理器'], label: '文件资源管理器', exe: 'explorer.exe', system: true },
  { names: ['命令提示符', 'cmd', '终端'], label: '命令提示符', exe: 'cmd.exe', system: true },
  { names: ['浏览器', 'chrome', 'google chrome'], label: 'Google Chrome', paths: [
    '%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe',
    '%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe',
    '%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe'
  ] },
  { names: ['edge', 'microsoft edge'], label: 'Microsoft Edge', paths: [
    '%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe',
    '%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe'
  ] },
  { names: ['设置'], label: '设置', uri: 'ms-settings:' }
];

function expandEnv(p) {
  return p.replace(/%([^%]+)%/g, (_, name) => process.env[name] || '');
}

function resolveApp(app) {
  if (app.system) return app.exe;
  if (app.uri) return 'ms-settings:';
  for (const candidate of app.paths || []) {
    const p = expandEnv(candidate);
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function matchApp(rawName) {
  const name = String(rawName || '').trim().toLowerCase().replace(/[。！？!?\s]+$/, '');
  for (const app of APPS) {
    if (app.names.some((n) => n.toLowerCase() === name)) return app;
  }
  return null;
}

/** Returns { ok, label, canonical, dryRun } or null when the model is needed. */
function parseLocalCommand(text, options = {}) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  const m = s.match(OPEN_RE);
  if (!m) return null;
  const app = matchApp(m[1]);
  if (!app) return null;
  const target = resolveApp(app);
  if (!target) return null;
  return { ok: true, label: app.label, canonical: '打开' + app.label, target, uri: !!app.uri, dryRun: !!options.testMode };
}

function runLocalCommand(plan) {
  if (!plan || !plan.ok) return { ok: false, error: '未知本地指令' };
  if (plan.dryRun) return { ok: true, label: plan.label, dryRun: true, tokens: 0 };
  const args = plan.uri ? ['/c', 'start', '', plan.target] : [];
  const cmd = plan.uri ? 'cmd.exe' : plan.target;
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return { ok: true, label: plan.label, tokens: 0 };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { parseLocalCommand, runLocalCommand, matchApp, APPS, OPEN_RE };
