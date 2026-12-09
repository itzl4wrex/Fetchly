'use strict';
// Used by the crash test: starts a download and is then killed without warning.
const { Engine } = require('../src/main/engine');
const http = require('../src/main/http');
const [stateFile, baseDir, url] = process.argv.slice(2);
const e = new Engine({ http, stateFile, settings: { baseDir, sortFolders: false, connections: 4, adaptive: false, checkpointMs: 150, adaptIntervalMs: 200 } });
e.load().then(() => { e.add({ url }); setInterval(() => {}, 1000); });
