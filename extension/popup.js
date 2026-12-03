import { getCfg, status } from './api.js';

const TEXT = {
  connected: ['Connected to the Fetchly app', 'ok', 'Your downloads go to Fetchly.'],
  offline: ['Fetchly is not running', 'bad', 'Open the Fetchly app. Until then, the browser downloads normally.'],
  unpaired: ['Not set up yet', 'warn', 'Open Settings and paste the code from Fetchly (Settings > Browser extension).'],
  badcode: ['The code does not match', 'bad', 'Copy the code again from Fetchly (Settings > Browser extension).'],
};

(async () => {
  const cfg = await getCfg();
  const box = document.getElementById('enabled');
  box.checked = cfg.enabled;
  box.addEventListener('change', () => chrome.storage.local.set({ enabled: box.checked }));
  document.getElementById('open').addEventListener('click', () => { chrome.runtime.openOptionsPage(); window.close(); });
  const s = await status(cfg);
  const [label, cls, hint] = TEXT[s];
  const pill = document.getElementById('state');
  pill.textContent = label; pill.className = `pill ${cls}`;
  document.getElementById('hint').textContent = hint;
})();
