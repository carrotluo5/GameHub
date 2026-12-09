const { contextBridge, ipcRenderer } = require('electron');

const methods = [
  'getLibrary', 'selectRoot', 'refresh', 'saveGame', 'pickCover', 'pickCoverDirectory', 'clearCoverDirectory',
  'pickContentTags', 'clearContentTags',
  'pickExecutable', 'clearCover', 'clearExecutable', 'launchGame',
  'openGameFolder', 'pickMtoolExecutable', 'saveMtoolSettings',
  'checkMtoolUpdate', 'applyMtoolUpdate', 'openMtoolReleasePage',
];

contextBridge.exposeInMainWorld('gameHub', Object.fromEntries(
  methods.map((method) => [method, async (...args) => {
    const result = await ipcRenderer.invoke('library:' + method, ...args);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }]),
));
