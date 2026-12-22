import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';

import {
  _expireEntry,
  ensureTempDir,
  registerTempFile,
  startTempFileServer,
  stopTempFileServer
} from '../src/utils/tempFileServer.js';

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

test('expired registry entries remove their owned temp file immediately', () => {
  const file = path.join(ensureTempDir(), `expiry-${process.pid}.txt`);
  fs.writeFileSync(file, 'temporary');
  const registration = registerTempFile(file, 'expired.txt');
  assert.equal(_expireEntry(registration.token), true);
  assert.equal(fs.existsSync(file), false);
});

test('starting the server sweeps files and staging folders left for over a day', async () => {
  const dayOld = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const oldFile = path.join(ensureTempDir(), `sweep-old-${process.pid}.txt`);
  const newFile = path.join(ensureTempDir(), `sweep-new-${process.pid}.txt`);
  const oldFolder = path.join(ensureTempDir(), `sweep-folder-${process.pid}`);
  fs.writeFileSync(oldFile, 'old');
  fs.writeFileSync(newFile, 'new');
  fs.mkdirSync(oldFolder);
  fs.writeFileSync(path.join(oldFolder, 'staged.txt'), 'old');
  fs.utimesSync(oldFile, dayOld, dayOld);
  fs.utimesSync(oldFolder, dayOld, dayOld);
  try {
    await startTempFileServer({ port: 0 });
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(oldFolder), false);
    assert.equal(fs.existsSync(newFile), true);
  } finally {
    await stopTempFileServer();
    fs.rmSync(newFile, { force: true });
  }
});

test('a bind failure rejects startup and leaves the server restartable', async () => {
  const blocker = http.createServer();
  const port = await listen(blocker);
  try {
    await assert.rejects(startTempFileServer({ port }), /EADDRINUSE/);
  } finally {
    await close(blocker);
  }

  const server = await startTempFileServer({ port: 0 });
  assert.equal(server.listening, true);
  await stopTempFileServer();
});
