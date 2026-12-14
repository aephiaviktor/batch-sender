'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

test('missing Bubblegum allows the main window to open and gives Crew a repair action', async (t) => {
  const handlers = new Map();
  let ready;
  let windowFile;
  const electron = {
    app: { whenReady: () => ({ then: fn => { ready = fn; } }), setName() {}, on() {} },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    Menu: { buildFromTemplate() {}, setApplicationMenu() {} },
    BrowserWindow: class { loadFile(file) { windowFile = file; } },
  };
  const load = Module._load;
  t.mock.method(Module, '_load', function (id, ...args) {
    if (id === 'electron') return electron;
    if (id === '@metaplex-foundation/mpl-bubblegum') {
      throw Object.assign(new Error(`Cannot find module '${id}'`), { code: 'MODULE_NOT_FOUND' });
    }
    return load.call(this, id, ...args);
  });
  require('../electron/main');
  ready();
  assert.match(windowFile, /renderer\.html$/);
  assert.ok(handlers.has('updates:install'));
  const failure = await handlers.get('batch:get-crew')(null, {});
  assert.equal(failure.ok, false);
  assert.match(failure.message, /npm\.cmd run repair/);
  assert.match(failure.message, /mpl-bubblegum/);
});
