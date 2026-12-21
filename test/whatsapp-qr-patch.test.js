import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { patchWhatsAppPairingQr } from '../scripts/patch-whatsapp-web.js';

// The QR block of whatsapp-web.js's Client.js, as it runs inside the page.
const QR_BLOCK = `
                        const getQR = (ref) => 'rebuilt:' + ref;

                        const onRefChange = (_, ref) => {
                            if (ref == null) return;
                            window.onQRChangedEvent(getQR(ref));
                        };

                        window.onQRChangedEvent(
                            getQR(window.require('WAWebConnModel').Conn.ref),
                        ); // initial qr
                        window
                            .require('WAWebConnModel')
                            .Conn.on('change:ref', onRefChange); // future QR changes

                        // Remove QR listener once authentication succeeds
                        window
                            .require('WAWebBackendEventBus')
                            .BackendEventBus.on('open_socket_stream', () => {
                                window
                                    .require('WAWebConnModel')
                                    .Conn.off('change:ref', onRefChange);
                            });
`;

function withSource(source, run) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemix-wa-qr-patch-'));
  const filePath = path.join(tempDir, 'Client.js');
  try {
    fs.writeFileSync(filePath, source, 'utf8');
    run(filePath);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Run a QR block against a stand-in for the WhatsApp Web page. */
function runInPage(code, { ref, painted = null }) {
  const page = { painted, emitted: [], handlers: {}, observer: null, observing: false };
  const on = (event, handler) => { page.handlers[event] = handler; };
  const modules = {
    WAWebConnModel: { Conn: { ref, on, off: (event) => { delete page.handlers[event]; } } },
    WAWebBackendEventBus: { BackendEventBus: { on } }
  };
  vm.runInNewContext(code, {
    window: { require: (name) => modules[name], onQRChangedEvent: (qr) => page.emitted.push(qr) },
    document: {
      body: {},
      querySelector: () => page.painted && { getAttribute: () => page.painted, querySelector: () => ({}) }
    },
    MutationObserver: class {
      constructor(callback) { page.observer = callback; }
      observe() { page.observing = true; }
      disconnect() { page.observing = false; }
    }
  });
  return page;
}

test('the WhatsApp QR patch emits the code painted on the page and applies once', () => {
  withSource(QR_BLOCK, (filePath) => {
    assert.deepEqual(patchWhatsAppPairingQr(filePath), { changed: true });
    assert.deepEqual(patchWhatsAppPairingQr(filePath), { changed: false });

    const page = runInPage(fs.readFileSync(filePath, 'utf8'), { ref: 'a', painted: 'https://wa.me/#a' });
    page.handlers['change:ref'](null, 'b');
    page.painted = 'https://wa.me/#b';
    page.observer();
    page.observer();
    assert.deepEqual(page.emitted, ['https://wa.me/#a', 'https://wa.me/#b']);

    page.handlers.open_socket_stream();
    assert.equal(page.observing, false);
    assert.equal(page.handlers['change:ref'], undefined);
  });
});

test('the WhatsApp QR patch rebuilds the code only while the page paints none', () => {
  withSource(QR_BLOCK.replaceAll('\n', '\r\n'), (filePath) => {
    patchWhatsAppPairingQr(filePath);
    const patched = fs.readFileSync(filePath, 'utf8');
    assert.doesNotMatch(patched, /[^\r]\n/);

    const page = runInPage(patched, { ref: null });
    page.handlers['change:ref'](null, 'a');
    page.painted = 'https://wa.me/#a';
    page.observer();
    assert.deepEqual(page.emitted, ['rebuilt:a', 'https://wa.me/#a']);
  });
});

test('the WhatsApp QR patch rejects a library layout it does not know', () => {
  withSource('const unrelated = true;', (filePath) => {
    assert.throws(() => patchWhatsAppPairingQr(filePath), /Unsupported whatsapp-web\.js QR layout/);
  });
});
