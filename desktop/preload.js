'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('openmaicDesktop', {
  onStatus(callback) {
    ipcRenderer.on('bootstrap-status', (_event, payload) => callback(payload));
  },
  retry() {
    ipcRenderer.send('retry-bootstrap');
  },
});
