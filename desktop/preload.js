'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('openmaicDesktop', {
  onStatus(callback) {
    ipcRenderer.on('bootstrap-status', (_event, payload) => callback(payload));
  },
  retry() {
    ipcRenderer.send('retry-bootstrap');
  },
  speech: {
    start(options) {
      return ipcRenderer.invoke('desktop-speech:start', options);
    },
    stop(sessionId) {
      return ipcRenderer.invoke('desktop-speech:stop', sessionId);
    },
    cancel(sessionId) {
      return ipcRenderer.invoke('desktop-speech:cancel', sessionId);
    },
  },
});
