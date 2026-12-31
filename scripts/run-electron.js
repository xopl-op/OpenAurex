'use strict';

/**
 * Cross-platform launcher used by npm scripts. It clears ELECTRON_RUN_AS_NODE
 * (which some IDE terminals inject) and starts the Electron binary that belongs
 * to this project, so no global electron / .bin shim is required.
 */

const { spawn } = require('node:child_process');

let electronPath;
try {
  electronPath = require('electron');
} catch (err) {
  console.error('[OpenAurex] Electron runtime not found. Run "npm install" first.');
  console.error(String(err && err.message ? err.message : err));
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronPath, process.argv.slice(2), { stdio: 'inherit', env, windowsHide: false });
child.on('error', (err) => {
  console.error('[OpenAurex] Failed to launch Electron:', err.message);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code == null ? 1 : code);
});
