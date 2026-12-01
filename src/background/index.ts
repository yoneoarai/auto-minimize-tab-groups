import { BrowserAdapter } from '../adapters/browser-adapter';
import { ConfigManager } from '../core/config-manager';
import { GroupManager } from '../core/group-manager';
import { TabOrganizer } from '../core/tab-organizer';
import { RuleEngine } from '../core/rule-engine';
import { ExtensionConfig } from '../types/config';
import { STARTUP_DELAY_MS, INSTALL_DELAY_MS } from '../common/constants';

// Instantiate core layers
const browserAdapter = new BrowserAdapter();
const configManager = new ConfigManager(browserAdapter);
const groupManager = new GroupManager(browserAdapter, configManager);
const tabOrganizer = new TabOrganizer(browserAdapter, configManager, RuleEngine);

let configLoadPromise: Promise<ExtensionConfig> | null = null;
let previousConfig: ExtensionConfig | null = null;

/**
 * Ensures configuration has been loaded from storage before any event handler
 * reads or mutates state (prevents MV3 service-worker wake-up races).
 */
async function ensureConfigLoaded(): Promise<ExtensionConfig> {
  if (configManager.isLoaded()) {
    return configManager.getConfig();
  }
  if (!configLoadPromise) {
    configLoadPromise = configManager.loadConfig().then((cfg) => {
      previousConfig = cfg;
      return cfg;
    });
  }
  return configLoadPromise;
}

/**
 * Checks whether any rule-matching or grouping behavior settings changed between configs.
 */
function hasGroupingRulesChanged(prev: ExtensionConfig | null, next: ExtensionConfig): boolean {
  if (!prev) return true;
  if (!prev.enabled && next.enabled) return true;
  if (prev.unmatchedTabBehavior !== next.unmatchedTabBehavior) return true;
  if (prev.keepNewTabsInGroup !== next.keepNewTabsInGroup) return true;
  if (JSON.stringify(prev.generalGroup) !== JSON.stringify(next.generalGroup)) return true;

  const stripOrder = (rules: ExtensionConfig['rules']) =>
    (rules || []).map(({ order: _order, ...rest }) => rest);

  return JSON.stringify(stripOrder(prev.rules)) !== JSON.stringify(stripOrder(next.rules));
}

/**
 * Checks whether tab-strip ordering settings or rule positions changed between configs.
 */
function hasOrderingChanged(prev: ExtensionConfig | null, next: ExtensionConfig): boolean {
  if (!prev) return true;
  if (prev.groupOrdering !== next.groupOrdering) return true;

  const orderSnapshot = (rules: ExtensionConfig['rules']) =>
    (rules || []).map((r) => `${r.id}:${r.order}`);

  return JSON.stringify(orderSnapshot(prev.rules)) !== JSON.stringify(orderSnapshot(next.rules));
}

/**
 * Updates toolbar action icon and badge to reflect paused/disabled states.
 */
async function updateActionBadge(config = configManager.getConfig()): Promise<void> {
  try {
    if (!config.enabled) {
      await browserAdapter.setIcon?.({
        path: {
          16: 'icons/icon-16.png',
          32: 'icons/icon-32.png',
          48: 'icons/icon-48.png',
          128: 'icons/icon-128.png',
        },
      });
      await browserAdapter.setBadgeText?.({ text: 'OFF' });
      await browserAdapter.setBadgeBackgroundColor?.({ color: '#5f6368' });
    } else if (config.collapsePaused) {
      // Swap to red paused icon and clear text badge
      await browserAdapter.setIcon?.({
        path: {
          16: 'icons/icon-paused-16.png',
          32: 'icons/icon-paused-32.png',
          48: 'icons/icon-paused-48.png',
          128: 'icons/icon-paused-128.png',
        },
      });
      await browserAdapter.setBadgeText?.({ text: '' });
    } else {
      // Restore standard icon and clear badge
      await browserAdapter.setIcon?.({
        path: {
          16: 'icons/icon-16.png',
          32: 'icons/icon-32.png',
          48: 'icons/icon-48.png',
          128: 'icons/icon-128.png',
        },
      });
      await browserAdapter.setBadgeText?.({ text: '' });
    }
  } catch {
    // Non-fatal if badge or icon cannot be updated
  }
}

/**
 * Initializes the extension state by loading settings, optionally organizing all tabs,
 * and setting up initial timers.
 */
async function initialize(organizeExistingTabs: boolean): Promise<void> {
  try {
    const config = await ensureConfigLoaded();
    await updateActionBadge(config);
    if (organizeExistingTabs && config.enabled) {
      await tabOrganizer.organizeAllTabs();
    }
    await groupManager.refreshGroupTimers();
  } catch (error) {
    console.error('Failed to initialize Tabbi:', error);
  }
}

// React to config updates
configManager.onConfigChanged((config) => {
  const prev = previousConfig;
  previousConfig = config;

  updateActionBadge(config).catch(() => {});

  if (config.enabled) {
    const rulesChanged = hasGroupingRulesChanged(prev, config);
    const orderingChanged = hasOrderingChanged(prev, config);

    if (rulesChanged && config.reorganizeOnRuleChange) {
      tabOrganizer.organizeAllTabs().catch((err) => {
        console.warn('Error organizing tabs on config change:', err);
      });
    } else if (orderingChanged || rulesChanged) {
      tabOrganizer.orderAllGroups().catch((err) => {
        console.warn('Error ordering groups on config change:', err);
      });
    }
  }
});

// Handle keyboard commands
browserAdapter.onCommand?.(async (command) => {
  if (command === 'toggle-pause') {
    await ensureConfigLoaded();
    const isPaused = configManager.isCollapsePaused();
    await configManager.setCollapsePaused(!isPaused);
  }
});

// Attach event listeners
browserAdapter.onTabActivated(async (activeInfo) => {
  await ensureConfigLoaded();
  await groupManager.handleTabActivated(activeInfo);
});

browserAdapter.onTabCreated(async (tab) => {
  await ensureConfigLoaded();
  await tabOrganizer.handleTabCreated(tab);
  let latestTab = tab;
  if (tab.id) {
    try {
      latestTab = await browserAdapter.getTab(tab.id);
    } catch {
      // Tab may have been closed immediately
    }
  }
  await groupManager.handleTabCreated(latestTab);
});

browserAdapter.onTabUpdated(async (tabId, changeInfo, tab) => {
  await ensureConfigLoaded();
  await tabOrganizer.handleTabUpdated(tabId, changeInfo, tab);
  await groupManager.handleTabUpdated(tabId, changeInfo, tab);
});

browserAdapter.onTabRemoved((tabId, removeInfo) => {
  tabOrganizer.handleTabRemoved(tabId);
  groupManager.handleTabRemoved(tabId, removeInfo);
});

browserAdapter.onTabGroupUpdated(async (group) => {
  await ensureConfigLoaded();
  await groupManager.handleTabGroupUpdated(group);
});

browserAdapter.onWindowFocusChanged(async (windowId) => {
  await ensureConfigLoaded();
  groupManager.handleWindowFocusChanged(windowId);
});

browserAdapter.onStartup(() => {
  setTimeout(async () => {
    await initialize(true);
  }, STARTUP_DELAY_MS);
});

browserAdapter.onInstalled((details) => {
  if (details.reason === 'install') {
    browserAdapter.openOptionsPage?.().catch(() => {});
  }
  if (details.reason === 'install' || details.reason === 'update') {
    setTimeout(async () => {
      await initialize(true);
    }, INSTALL_DELAY_MS);
  }
});

// Restore config, icon, and collapse timers on script evaluation / service-worker wake-up
initialize(false).catch((error) => {
  console.error('Initial startup failure:', error);
});
