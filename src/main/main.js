'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

app.setName('OpenAurex');

// Optional isolated profile directory (used by automated checks and portable runs).
if (process.env.OPENAUREX_USER_DATA) {
  try {
    app.setPath('userData', path.resolve(process.env.OPENAUREX_USER_DATA));
  } catch {
    /* keep default */
  }
}

/**
 * Windows GUI apps have no attached console, so a startup failure would
 * vanish without a trace. Persist it next to the logs instead.
 */
function reportStartupFailure(err) {
  const message = err && err.stack ? err.stack : String(err);
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, 'startup-error.log'),
      `[${new Date().toISOString()}] ${message}\n`,
      'utf8'
    );
  } catch {
    /* ignore */
  }
  console.error('[OpenAurex] 启动失败：', err);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  const { startApp } = require('./app');
  let handle = null;

  app.on('second-instance', () => {
    if (handle) handle.openClient();
  });

  app
    .whenReady()
    .then(async () => {
      const flags = {
        startInIsland: process.argv.includes('--island'),
        startHidden: process.argv.includes('--hidden')
      };
      try {
        handle = await startApp(flags);
      } catch (err) {
        reportStartupFailure(err);
        app.exit(1);
      }
    })
    .catch((err) => {
      reportStartupFailure(err);
      app.exit(1);
    });

  // Tray-resident app: closing the client hides it instead of quitting.
  app.on('window-all-closed', () => {
    /* keep running until the user quits from the tray */
  });

  app.on('before-quit', () => {
    if (handle) handle.prepareQuit();
  });

  app.on('will-quit', () => {
    if (handle) handle.disposeSync();
  });

  app.on('activate', () => {
    if (handle) handle.openClient();
  });
}
