'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
const subscribe = (channel) => (cb) => {
  const listener = (_event, payload) => {
    try {
      cb(payload);
    } catch (err) {
      console.error('[OpenAurex preload]', channel, err);
    }
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('openaurex', {
  bootstrap: () => invoke('app:bootstrap'),
  updateConfig: (patch) => invoke('config:update', patch),

  engine: {
    start: () => invoke('engine:start'),
    stop: () => invoke('engine:stop'),
    restart: () => invoke('engine:restart'),
    send: (text) => invoke('engine:send', text),
    setExecute: (value) => invoke('engine:set-execute', value),
    openLogs: () => invoke('engine:open-logs')
  },

  duplex: {
    status: () => invoke('duplex:status'),
    setEnabled: (value) => invoke('duplex:set-enabled', value),
    sendPcm: (base64) => invoke('duplex:pcm', base64),
    interrupt: () => invoke('duplex:interrupt')
  },

  openIsland: () => invoke('window:open-island'),
  windowMinimize: () => invoke('window:minimize'),
  windowMaximizeToggle: () => invoke('window:maximize-toggle'),
  windowClose: () => invoke('window:close'),
  quit: () => invoke('app:quit'),

  onStateChanged: subscribe('state:changed'),
  onEngineEvent: subscribe('engine:event'),
  onVoiceEvent: subscribe('voice:event'),
  onDuplexEvent: subscribe('duplex:event'),
  onWindowMaximized: subscribe('window:maximized'),
  onIslandChanged: subscribe('window:island-changed')
});
