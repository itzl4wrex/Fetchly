'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const on = (channel) => (cb) => { const fn = (_e, d) => cb(d); ipcRenderer.on(channel, fn); return () => ipcRenderer.removeListener(channel, fn); };

contextBridge.exposeInMainWorld('api', {
  list: call('dl:list'), add: call('dl:add'), probe: call('dl:probe'),
  pause: call('dl:pause'), prioritize: call('dl:prioritize'), resume: call('dl:resume'), retry: call('dl:retry'), remove: call('dl:remove'),
  pauseAll: call('dl:pauseAll'), resumeAll: call('dl:resumeAll'), clearCompleted: call('dl:clearCompleted'),
  open: call('dl:open'), show: call('dl:show'), copyLink: call('dl:copyLink'),
  getSettings: call('settings:get'), setSettings: call('settings:set'),
  getPairing: call('pair:get'), regeneratePairing: call('pair:regenerate'), openExtensionFolder: call('ext:openFolder'),
  chooseFolder: call('dialog:folder'),
  onUpdate: on('dl:update'), onRemoved: on('dl:removed'), onClipboard: on('clipboard:url'), onTheme: on('theme:changed'),
});
