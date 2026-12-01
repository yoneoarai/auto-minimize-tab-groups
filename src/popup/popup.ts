import { BrowserAdapter } from '../adapters/browser-adapter';
import { ConfigManager } from '../core/config-manager';

const browserAdapter = new BrowserAdapter();
const configManager = new ConfigManager(browserAdapter);

async function refreshDisplay(): Promise<void> {
  const config = configManager.getConfig();
  const isEnabled = config.enabled ?? true;
  const isPaused = Boolean(config.collapsePaused);

  const toggle = document.getElementById('popup-enable-toggle') as HTMLInputElement;
  if (toggle) {
    toggle.checked = isEnabled;
  }

  const pauseToggle = document.getElementById('popup-pause-collapse-toggle') as HTMLInputElement;
  const pauseCard = document.getElementById('pause-collapse-card');
  if (pauseToggle) {
    pauseToggle.checked = isPaused;
    pauseToggle.disabled = !isEnabled;
  }
  if (pauseCard) {
    if (!isEnabled) {
      pauseCard.classList.add('disabled');
    } else {
      pauseCard.classList.remove('disabled');
    }
  }

  const rulesCountEl = document.getElementById('stat-rules-count');
  if (rulesCountEl) {
    rulesCountEl.textContent = String(config.rules?.length || 0);
  }

  const timeoutEl = document.getElementById('stat-timeout');
  if (timeoutEl) {
    timeoutEl.textContent = `${configManager.getTimeoutSeconds()}s`;
    if (!isEnabled) {
      const space = document.createTextNode(' ');
      const badge = document.createElement('span');
      badge.className = 'off-badge';
      badge.textContent = 'Off';
      timeoutEl.appendChild(space);
      timeoutEl.appendChild(badge);
    } else if (isPaused) {
      const space = document.createTextNode(' ');
      const badge = document.createElement('span');
      badge.className = 'paused-badge';
      badge.textContent = 'Paused';
      timeoutEl.appendChild(space);
      timeoutEl.appendChild(badge);
    }
  }

  const groupsCountEl = document.getElementById('stat-groups-count');
  if (groupsCountEl) {
    try {
      const groups = await browserAdapter.queryTabGroups({});
      groupsCountEl.textContent = String(groups.length);
    } catch {
      groupsCountEl.textContent = '0';
    }
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  await configManager.loadConfig();
  await refreshDisplay();

  const toggle = document.getElementById('popup-enable-toggle') as HTMLInputElement;
  if (toggle) {
    toggle.addEventListener('change', async () => {
      await configManager.setEnabled(toggle.checked);
    });
  }

  const pauseToggle = document.getElementById('popup-pause-collapse-toggle') as HTMLInputElement;
  if (pauseToggle) {
    pauseToggle.addEventListener('change', async () => {
      await configManager.setCollapsePaused(pauseToggle.checked);
    });
  }

  const openSettingsBtn = document.getElementById('open-settings-btn');
  if (openSettingsBtn) {
    openSettingsBtn.addEventListener('click', async () => {
      try {
        if (browserAdapter.openOptionsPage) {
          await browserAdapter.openOptionsPage();
        } else {
          window.open('options.html');
        }
      } catch {
        window.open('options.html');
      }
      window.close();
    });
  }

  configManager.onConfigChanged(() => {
    refreshDisplay();
  });
});
