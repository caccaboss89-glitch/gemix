// TEMPORARY: make whatsapp-web.js emit the QR that WhatsApp Web shows, after install.
// Remove this script and the postinstall hook once the pinned dependency ships it
// (whatsapp-web.js issue #202000, PR #202009).
//
// WhatsApp Web paints a `https://wa.me/settings/linked_devices#...` QR and exposes
// it as `data-ref`. The library rebuilds the code without that prefix, and a phone
// that scans it is logged out again moments later.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PATCH_MARKER = 'const emitPaintedQR = () => {';

// Each `find` must occur exactly once in Client.js.
const REPLACEMENTS = [
  {
    find: `                        const onRefChange = (_, ref) => {
                            if (ref == null) return;
                            window.onQRChangedEvent(getQR(ref));
                        };

                        window.onQRChangedEvent(
                            getQR(window.require('WAWebConnModel').Conn.ref),
                        ); // initial qr
`,
    replace: `                        let lastQR = null;
                        let paintedQRSeen = false;
                        const emitQR = (code) => {
                            if (!code || code === lastQR) return;
                            lastQR = code;
                            window.onQRChangedEvent(code);
                        };
                        const emitPaintedQR = () => {
                            const holder = document.querySelector('[data-ref]');
                            const code = holder?.getAttribute('data-ref');
                            if (!code || !holder.querySelector('canvas')) return false;
                            paintedQRSeen = true;
                            emitQR(code);
                            return true;
                        };

                        // The rebuilt code is only a fallback for pages that paint none.
                        const onRefChange = (_, ref) => {
                            if (ref == null) return;
                            if (!emitPaintedQR() && !paintedQRSeen) emitQR(getQR(ref));
                        };

                        if (!emitPaintedQR()) {
                            const ref = window.require('WAWebConnModel').Conn.ref;
                            if (ref) emitQR(getQR(ref));
                        } // initial qr
                        const qrObserver = new MutationObserver(() => emitPaintedQR());
                        qrObserver.observe(document.body, {
                            subtree: true,
                            childList: true,
                            attributes: true,
                            attributeFilter: ['data-ref'],
                        });
`
  },
  {
    find: `                            .BackendEventBus.on('open_socket_stream', () => {
`,
    replace: `                            .BackendEventBus.on('open_socket_stream', () => {
                                qrObserver.disconnect();
`
  }
];

function patchWhatsAppPairingQr(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  if (source.includes(PATCH_MARKER)) return { changed: false };

  const crlf = source.includes('\r\n');
  let patched = crlf ? source.replaceAll('\r\n', '\n') : source;
  for (const { find, replace } of REPLACEMENTS) {
    if (patched.split(find).length !== 2) {
      throw new Error(`Unsupported whatsapp-web.js QR layout in ${filePath}`);
    }
    patched = patched.replace(find, () => replace);
  }
  fs.writeFileSync(filePath, crlf ? patched.replaceAll('\n', '\r\n') : patched, 'utf8');
  return { changed: true };
}

function main() {
  const filePath = path.join(__dirname, '..', 'node_modules', 'whatsapp-web.js', 'src', 'Client.js');
  if (!fs.existsSync(filePath)) {
    throw new Error(`Cannot find whatsapp-web.js client source at ${filePath}`);
  }
  const { changed } = patchWhatsAppPairingQr(filePath);
  console.log(`[postinstall] Temporary WhatsApp Web QR patch ${changed ? 'applied' : 'already present'}.`);
}

const invokedPath = process.argv[1] && path.resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) main();

export { patchWhatsAppPairingQr };
