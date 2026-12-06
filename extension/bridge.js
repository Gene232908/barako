// Runs only on the admin site (see manifest.json). Passes messages between the Jobs tab and background.js.
const VERSION = chrome.runtime.getManifest().version;
let port = null;

const toPage = (msg) => window.postMessage({ source: 'gw-ext', ...msg }, location.origin);

const connect = () => {
  port = chrome.runtime.connect({ name: 'gw-autoapply' });
  port.onMessage.addListener(toPage);
  port.onDisconnect.addListener(() => {
    port = null;
    toPage({ type: 'disconnected' });
  });
};

window.addEventListener('message', (e) => {
  if (e.source !== window || e.origin !== location.origin) return;
  const msg = e.data;
  if (!msg || msg.source !== 'gw-page') return;
  if (msg.type === 'ping') return toPage({ type: 'ready', version: VERSION });
  if (!port) connect();
  port.postMessage(msg);
});

toPage({ type: 'ready', version: VERSION });
