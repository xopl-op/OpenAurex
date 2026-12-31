'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
const subscribe = (channel) => (cb) => {
  const listener = (_event, payload) => {
    try {
      cb(payload);
    } catch (err) {
      console.error('[OpenAurex island preload]', channel, err);
    }
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('aurexIsland', {
  bootstrap: () => invoke('app:bootstrap'),
  getState: () => invoke('island:get-state'),
  expand: () => invoke('island:expand'),
  requestCollapse: () => invoke('island:request-collapse'),
  shrink: () => invoke('island:shrink'),
  hide: () => invoke('island:hide'),
  openClient: () => invoke('island:open-client'),
  engineSend: (text) => invoke('engine:send', text),

  onIslandState: subscribe('island:state'),
  onStateChanged: subscribe('state:changed'),
  onEngineEvent: subscribe('engine:event'),
  onVoiceEvent: subscribe('voice:event'),
  onDuplexEvent: subscribe('duplex:event')
});
