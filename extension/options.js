import { getCfg, status } from './api.js';
import { parsePairing } from './lib.js';

const $ = (id) => document.getElementById(id);
const MESSAGES = {
  connected: ['Connected. Downloads will go to Fetchly.', 'ok'],
  offline: ['Saved, but the Fetchly app is not running right now.', 'warn'],
  unpaired: ['Paste the code from the Fetchly app first.', 'warn'],
  badcode: ['The app did not accept this code. Copy it again from Fetchly.', 'bad'],
};

async function test() {
  const s = await status(await getCfg());
  const [text, cls] = MESSAGES[s];
  $('result').textContent = text; $('result').className = `pill ${cls}`;
}

(async () => {
  const cfg = await getCfg();
  $('pairing').value = cfg.pairing;
  for (const k of ['enabled', 'sendCookies']) { $(k).checked = cfg[k]; $(k).addEventListener('change', () => chrome.storage.local.set({ [k]: $(k).checked })); }
  for (const k of ['minSizeMB', 'onlyTypes', 'skipDomains']) { $(k).value = cfg[k]; $(k).addEventListener('change', () => chrome.storage.local.set({ [k]: k === 'minSizeMB' ? Math.max(0, Number($(k).value) || 0) : $(k).value.trim() })); }
  $('save').addEventListener('click', async () => {
    const code = $('pairing').value.trim();
    if (code && !parsePairing(code)) { $('result').textContent = 'This does not look like a Fetchly code. It starts with FTCH-.'; $('result').className = 'pill bad'; return; }
    await chrome.storage.local.set({ pairing: code });
    await test();
  });
  if (cfg.pairing) test();
})();
