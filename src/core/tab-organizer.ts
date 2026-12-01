import { IBrowserAdapter, BrowserTab, TabChangeInfo } from '../types/browser';
import { ConfigManager } from './config-manager';
import { RuleEngine } from './rule-engine';
import { TabGroupColor } from '../types/rules';
import { DEFAULT_GENERAL_GROUP_NAME, FALLBACK_SETTLE_DELAY_MS } from '../common/constants';

const PENDING_ASSIGNMENT_WINDOW_MS = 1000;

/**
 * Service that organizes tabs into named, colored groups based on configured URL rules.
 * Handles automatic group creation, membership, group ordering, and respects user manual moves.
 */
export class TabOrganizer {
  private manualOverrides: Set<number> = new Set();
  private pendingGroupTargets: Map<number, number | 'creating'> = new Map();
  private pendingGroupTimers: Map<number, ReturnType<typeof setTimeout>> = new Map();
  private pendingFallbackTimers: Map<number, ReturnType<typeof setTimeout>> = new Map();
  private tabUrls: Map<number, string> = new Map();
  private windowOrderPromises: Map<number, Promise<void>> = new Map();
  private windowGroupPromises: Map<number, Promise<void>> = new Map();

  constructor(
    private browserAdapter: IBrowserAdapter,
    private configManager: ConfigManager,
    private ruleEngine: typeof RuleEngine = RuleEngine
  ) {}

  /**
   * Returns true if the URL is a browser new-tab / start page.
   */
  public static isNewTabUrl(url: string): boolean {
    const trimmed = (url || '').trim();
    return /^(?:about:(?:newtab|home|privatebrowsing)|(?:chrome|edge|brave):\/\/(?:newtab|new-tab-page)|(?:opera|vivaldi):\/\/startpage|chrome-search:\/\/local-ntp)(?:[/?#].*)?$/i.test(
      trimmed
    );
  }

  /**
   * Returns true if the URL is empty or about:blank.
   */
  public static isBlankUrl(url: string): boolean {
    const trimmed = (url || '').trim();
    return trimmed === '' || /^about:blank(?:[?#].*)?$/i.test(trimmed);
  }

  /**
   * Returns true if the URL uses an internal or non-web browser scheme
   * (e.g. about:, chrome://, edge://, extensions, data:, javascript:).
   */
  public static isInternalBrowserUrl(url: string): boolean {
    const trimmed = (url || '').trim();
    return /^(?:about:|(?:chrome|chrome-search|chrome-untrusted|devtools|edge|brave|vivaldi|opera|chrome-extension|moz-extension|safari-web-extension):\/\/|(?:view-source|javascript|data|blob):)/i.test(
      trimmed
    );
  }

  /**
   * Resolves the most up-to-date URL for a tab, preferring an explicit changeInfo URL
   * or a non-blank pendingUrl when the tab is navigating away from a blank/new-tab page.
   */
  public static resolveEffectiveUrl(tab: BrowserTab, explicitUrl?: string): string | undefined {
    if (explicitUrl && explicitUrl.trim()) {
      return explicitUrl;
    }

    const pending = tab.pendingUrl?.trim();
    const current = tab.url?.trim();

    if (pending && !TabOrganizer.isBlankUrl(pending)) {
      if (
        !current ||
        TabOrganizer.isBlankUrl(current) ||
        TabOrganizer.isNewTabUrl(current) ||
        !TabOrganizer.isInternalBrowserUrl(pending)
      ) {
        return pending;
      }
    }

    return current || pending || undefined;
  }

  /**
   * Returns current manual overrides set.
   */
  public getManualOverrides(): Set<number> {
    return new Set(this.manualOverrides);
  }

  /**
   * Clears all manual overrides.
   */
  public clearManualOverrides(): void {
    this.manualOverrides.clear();
  }

  /**
   * Clears all active internal timers (useful for shutdown/test teardown).
   */
  public dispose(): void {
    for (const timer of this.pendingGroupTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingGroupTimers.clear();
    this.pendingGroupTargets.clear();

    for (const timer of this.pendingFallbackTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingFallbackTimers.clear();
  }

  private beginPendingGroupAssignment(tabId: number, targetGroupId: number | 'creating'): void {
    const existingTimer = this.pendingGroupTimers.get(tabId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.pendingGroupTimers.delete(tabId);
    }
    this.pendingGroupTargets.set(tabId, targetGroupId);
  }

  private endPendingGroupAssignment(tabId: number, finalGroupId?: number): void {
    if (finalGroupId !== undefined) {
      this.pendingGroupTargets.set(tabId, finalGroupId);
    }
    const existingTimer = this.pendingGroupTimers.get(tabId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const timer = setTimeout(() => {
      this.pendingGroupTargets.delete(tabId);
      this.pendingGroupTimers.delete(tabId);
    }, PENDING_ASSIGNMENT_WINDOW_MS);
    if (typeof (timer as any).unref === 'function') {
      (timer as any).unref();
    }
    this.pendingGroupTimers.set(tabId, timer);
  }

  private clearPendingFallback(tabId: number): void {
    const existing = this.pendingFallbackTimers.get(tabId);
    if (existing) {
      clearTimeout(existing);
      this.pendingFallbackTimers.delete(tabId);
    }
  }

  private scheduleFallbackSettle(tabId: number): void {
    // Don't reset an already-scheduled settle timer if the tab keeps emitting loading updates
    if (this.pendingFallbackTimers.has(tabId)) {
      return;
    }

    const timer = setTimeout(async () => {
      this.pendingFallbackTimers.delete(tabId);
      try {
        const freshTab = await this.browserAdapter.getTab(tabId);
        // Evaluate as settled even if subresources are still loading
        await this.organizeTab({ ...freshTab, status: 'complete' });
      } catch {
        // Tab was closed before settle timer fired
      }
    }, FALLBACK_SETTLE_DELAY_MS);

    if (typeof (timer as any).unref === 'function') {
      (timer as any).unref();
    }
    this.pendingFallbackTimers.set(tabId, timer);
  }

  private enqueueWindowGroupOp(windowId: number | undefined, op: () => Promise<void>): Promise<void> {
    const key = windowId ?? -1;
    const prev = this.windowGroupPromises.get(key) || Promise.resolve();
    const next = prev.then(op).catch((err) => {
      console.warn(`Failed to execute tab grouping operation in window ${key}:`, err);
    });
    this.windowGroupPromises.set(key, next);
    return next;
  }

  /**
   * Evaluates a tab's URL against rules and assigns it to the matching group.
   */
  public async organizeTab(tab: BrowserTab): Promise<void> {
    if (!tab.id) return;

    // Pinned tabs must never be organized into groups
    if (tab.pinned) return;

    const config = this.configManager.getConfig();
    if (!config.enabled) return;

    // Respect manual overrides: if the user moved this tab, do not re-assign until URL navigates
    if (this.manualOverrides.has(tab.id)) {
      return;
    }

    let effectiveTab: BrowserTab = { ...tab };
    let url = TabOrganizer.resolveEffectiveUrl(effectiveTab);

    if (
      !url ||
      effectiveTab.pinned === undefined ||
      effectiveTab.windowId === undefined ||
      effectiveTab.groupId === undefined
    ) {
      try {
        const fullTab = await this.browserAdapter.getTab(tab.id);
        effectiveTab = {
          ...fullTab,
          // Preserve explicit overrides passed by callers (e.g., settled status or changeInfo.url)
          url: tab.url || fullTab.url,
          pendingUrl: tab.pendingUrl ?? fullTab.pendingUrl,
          pinned: tab.pinned !== undefined ? tab.pinned : fullTab.pinned,
          status: tab.status !== undefined ? tab.status : fullTab.status,
        };
        url = TabOrganizer.resolveEffectiveUrl(effectiveTab);
      } catch {
        if (!url) return;
      }
    }

    if (effectiveTab.pinned) return;
    if (!url) return;

    // Handle blank URLs (about:blank):
    // Transient blank tabs (loading, opened via link/openerTabId, or with pendingUrl) must never
    // be moved into General or ungrouped — doing so causes severe group thrashing.
    if (TabOrganizer.isBlankUrl(url)) {
      this.tabUrls.set(tab.id, url);
      const isTransientBlank =
        effectiveTab.status === 'loading' ||
        effectiveTab.openerTabId !== undefined ||
        Boolean(effectiveTab.pendingUrl);
      if (isTransientBlank) {
        return;
      }
      await this.handleNewEmptyTab(effectiveTab, config);
      return;
    }

    // Handle new, empty tabs (chrome://newtab/, about:newtab, edge://newtab/, etc.)
    if (TabOrganizer.isNewTabUrl(url)) {
      this.tabUrls.set(tab.id, url);
      await this.handleNewEmptyTab(effectiveTab, config);
      return;
    }

    // Skip other internal browser schemes (e.g. chrome://settings, about:config, extensions)
    if (TabOrganizer.isInternalBrowserUrl(url)) {
      this.clearPendingFallback(tab.id);
      return;
    }

    this.tabUrls.set(tab.id, url);

    const allRules = this.configManager.getRules();
    const activeRules =
      config.unmatchedTabBehavior === 'general-group'
        ? allRules
        : allRules.filter((r) => !r.isFallback);

    const matchedRule = this.ruleEngine.matchUrl(url, activeRules);

    if (!matchedRule) {
      this.clearPendingFallback(tab.id);
      return;
    }

    // Avoid moving a still-loading tab into the catch-all fallback group prematurely.
    // Links often pass through interstitial/redirect URLs while loading before landing on a
    // URL that matches a specific rule (often the group the tab is already in).
    if (matchedRule.isFallback && effectiveTab.status === 'loading') {
      this.scheduleFallbackSettle(tab.id);
      return;
    }

    this.clearPendingFallback(tab.id);
    await this.assignTabToNamedGroup(effectiveTab, matchedRule.name, matchedRule.color, url);
  }

  /**
   * Handles new, empty tabs according to the `keepNewTabsInGroup` preference.
   */
  private async handleNewEmptyTab(
    tab: BrowserTab,
    config: ReturnType<ConfigManager['getConfig']>
  ): Promise<void> {
    if (!tab.id) return;
    this.clearPendingFallback(tab.id);

    // Default behavior (keepNewTabsInGroup !== false): keep the new empty tab in whatever
    // group it was created in (or ungrouped if created outside a group) until it navigates.
    if (config.keepNewTabsInGroup !== false) {
      return;
    }

    // When disabled, move new empty tabs out of their creation group:
    // into the Catch-All group if enabled, or ungroup them if leave-ungrouped.
    if (config.unmatchedTabBehavior === 'general-group') {
      const fallbackRule = this.configManager.getRules().find((r) => r.isFallback);
      const targetName =
        fallbackRule?.name || config.generalGroup?.name || DEFAULT_GENERAL_GROUP_NAME;
      const targetColor = fallbackRule?.color || config.generalGroup?.color || 'grey';
      await this.assignTabToNamedGroup(tab, targetName, targetColor, this.tabUrls.get(tab.id));
    } else if (
      tab.groupId !== undefined &&
      tab.groupId !== -1 &&
      this.browserAdapter.ungroupTabs
    ) {
      const tabId = tab.id;
      await this.enqueueWindowGroupOp(tab.windowId, async () => {
        if (this.manualOverrides.has(tabId)) return;
        this.beginPendingGroupAssignment(tabId, -1);
        try {
          await this.browserAdapter.ungroupTabs!([tabId]);
        } finally {
          this.endPendingGroupAssignment(tabId, -1);
        }
      });
    }
  }

  /**
   * Assigns a tab to a group with the given name and color, creating the group if needed.
   * Serialized per window to prevent duplicate group creation and stale-state races.
   */
  private async assignTabToNamedGroup(
    tab: BrowserTab,
    name: string,
    color: TabGroupColor,
    expectedUrl?: string
  ): Promise<void> {
    if (!tab.id || !this.browserAdapter.groupTabs) return;
    const tabId = tab.id;

    await this.enqueueWindowGroupOp(tab.windowId, async () => {
      if (this.manualOverrides.has(tabId)) return;

      // Abort if the tab has already navigated to a newer URL while queued
      if (expectedUrl && this.tabUrls.get(tabId) && this.tabUrls.get(tabId) !== expectedUrl) {
        return;
      }

      // Refresh tab's current state to avoid stale groupId/windowId/pinned checks
      let currentTab: BrowserTab = tab;
      try {
        currentTab = await this.browserAdapter.getTab(tabId);
      } catch {
        // Use snapshot if getTab fails (e.g., tab not in adapter or already closed)
      }

      if (currentTab.pinned) return;

      const windowId = currentTab.windowId ?? tab.windowId;
      const groups = await this.browserAdapter.queryTabGroups({ windowId });

      // Look for an existing group in the same window with matching title and color
      const targetGroup = groups.find(
        (g) =>
          (g.title || '').trim().toLowerCase() === name.trim().toLowerCase() &&
          (g.color || '').toLowerCase() === color.toLowerCase()
      );

      if (targetGroup) {
        if (currentTab.groupId !== targetGroup.id) {
          this.beginPendingGroupAssignment(tabId, targetGroup.id);
          try {
            await this.browserAdapter.groupTabs!({
              tabIds: [tabId],
              groupId: targetGroup.id,
            });
          } finally {
            this.endPendingGroupAssignment(tabId, targetGroup.id);
          }
        }
      } else {
        // Create new group in window
        this.beginPendingGroupAssignment(tabId, 'creating');
        let createdGroupId: number | undefined;
        try {
          createdGroupId = await this.browserAdapter.groupTabs!({
            tabIds: [tabId],
            createProperties: windowId ? { windowId } : undefined,
          });
          this.pendingGroupTargets.set(tabId, createdGroupId);

          await this.browserAdapter.updateTabGroup(createdGroupId, {
            title: name,
            color,
          });

          // Immediately position the new group according to configured tab strip order
          let winId = windowId;
          if (!winId) {
            try {
              const freshTab = await this.browserAdapter.getTab(tabId);
              winId = freshTab.windowId;
            } catch {}
          }
          if (winId) {
            await this.orderGroups(winId);
          }
        } finally {
          this.endPendingGroupAssignment(tabId, createdGroupId);
        }
      }
    });
  }

  /**
   * Re-evaluates and organizes all tabs across windows.
   */
  public async organizeAllTabs(windowId?: number): Promise<void> {
    const config = this.configManager.getConfig();
    if (!config.enabled) return;

    // Reset manual overrides so tabs are not permanently locked when re-organizing
    this.manualOverrides.clear();

    try {
      const windows = windowId
        ? [{ id: windowId }]
        : await this.browserAdapter.getAllWindows({ populate: false });

      for (const win of windows) {
        if (!win.id) continue;
        const tabs = await this.browserAdapter.queryTabs({ windowId: win.id });
        for (const tab of tabs) {
          if (!tab.pinned) {
            await this.organizeTab(tab);
          }
        }
        await this.orderGroups(win.id);
      }
    } catch (error) {
      console.warn('Error organizing tabs:', error);
    }
  }

  /**
   * Orders groups in all open windows according to configuration.
   */
  public async orderAllGroups(): Promise<void> {
    const config = this.configManager.getConfig();
    if (!config.enabled) return;

    try {
      const windows = await this.browserAdapter.getAllWindows({ populate: false });
      for (const win of windows) {
        if (win.id) {
          await this.orderGroups(win.id);
        }
      }
    } catch (error) {
      console.warn('Error ordering all groups:', error);
    }
  }

  /**
   * Orders groups in the specified window according to configuration.
   * Serializes per-window calls to avoid concurrent ordering races.
   */
  public async orderGroups(windowId: number): Promise<void> {
    const currentPromise = this.windowOrderPromises.get(windowId) || Promise.resolve();
    const nextPromise = currentPromise
      .then(() => this.doOrderGroups(windowId))
      .catch((err) => {
        console.warn(`Failed to order groups in window ${windowId}:`, err);
      });
    this.windowOrderPromises.set(windowId, nextPromise);
    return nextPromise;
  }

  /**
   * Internal implementation that calculates physical tab strip positions and applies ordered moves.
   */
  private async doOrderGroups(windowId: number): Promise<void> {
    if (!this.browserAdapter.moveTabGroup) return;

    const config = this.configManager.getConfig();
    if (!config.enabled) return;

    try {
      const [groups, tabs] = await Promise.all([
        this.browserAdapter.queryTabGroups({ windowId }),
        this.browserAdapter.queryTabs({ windowId }),
      ]);

      if (groups.length <= 1 || tabs.length <= 1) return;

      // Map each group to its tabs and its current physical visual start position in the window
      const groupPositionMap = new Map<number, { minIndex: number; tabCount: number }>();
      for (const group of groups) {
        const groupTabs = tabs.filter((t) => t.groupId === group.id);
        if (groupTabs.length > 0) {
          const minIndex = Math.min(...groupTabs.map((t) => (typeof t.index === 'number' ? t.index : 0)));
          groupPositionMap.set(group.id, { minIndex, tabCount: groupTabs.length });
        }
      }

      // Filter groups to only those with active tabs in this window
      const activeGroups = groups.filter((g) => groupPositionMap.has(g.id));
      if (activeGroups.length <= 1) return;

      // Determine the actual current physical order of groups in the tab strip from left to right
      const currentVisualOrder = [...activeGroups].sort(
        (a, b) => groupPositionMap.get(a.id)!.minIndex - groupPositionMap.get(b.id)!.minIndex
      );

      const targetSortedGroups = [...activeGroups];
      if (config.groupOrdering === 'alphabetical') {
        targetSortedGroups.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
      } else if (config.groupOrdering === 'manual') {
        const rules = config.rules || [];
        const ruleOrderMap = new Map<string, number>();
        rules.forEach((r, idx) => {
          ruleOrderMap.set(r.name.trim().toLowerCase(), typeof r.order === 'number' ? r.order : idx);
        });

        targetSortedGroups.sort((a, b) => {
          const titleA = (a.title || '').trim().toLowerCase();
          const titleB = (b.title || '').trim().toLowerCase();
          const orderA = ruleOrderMap.has(titleA) ? ruleOrderMap.get(titleA)! : 9999;
          const orderB = ruleOrderMap.has(titleB) ? ruleOrderMap.get(titleB)! : 9999;
          if (orderA !== orderB) {
            return orderA - orderB;
          }
          return titleA.localeCompare(titleB);
        });
      }

      // Check if the physical visual order already matches the target sorted order
      const alreadyInOrder = currentVisualOrder.every(
        (g, i) => g.id === targetSortedGroups[i].id
      );
      if (alreadyInOrder) return;

      // Position groups starting from the current physical position of the leftmost group
      const startingIndex = groupPositionMap.get(currentVisualOrder[0].id)!.minIndex;
      let nextIndex = startingIndex;
      for (const group of targetSortedGroups) {
        const info = groupPositionMap.get(group.id);
        const tabCount = info?.tabCount || 1;
        await this.browserAdapter.moveTabGroup(group.id, { index: nextIndex });
        nextIndex += tabCount;
      }
    } catch (error) {
      console.warn(`Failed to order groups in window ${windowId}:`, error);
    }
  }

  // ==========================================================================
  // BROWSER EVENT HANDLERS
  // ==========================================================================

  public handleTabCreated = async (tab: BrowserTab): Promise<void> => {
    if (tab.id) {
      this.manualOverrides.delete(tab.id);
      this.clearPendingFallback(tab.id);
      const url = TabOrganizer.resolveEffectiveUrl(tab);
      if (url) {
        this.tabUrls.set(tab.id, url);
      }
    }
    if (tab.pinned) {
      return;
    }
    await this.organizeTab(tab);
  };

  public handleTabUpdated = async (
    tabId: number,
    changeInfo: TabChangeInfo,
    tab: BrowserTab
  ): Promise<void> => {
    // If tab is pinned or was just pinned, never group it
    if (tab.pinned || changeInfo.pinned === true) {
      this.manualOverrides.delete(tabId);
      this.clearPendingFallback(tabId);
      return;
    }

    // If tab was unpinned, evaluate for grouping
    if (changeInfo.pinned === false) {
      this.manualOverrides.delete(tabId);
      await this.organizeTab({ ...tab, pinned: false });
      return;
    }

    const currentUrl = TabOrganizer.resolveEffectiveUrl(tab, changeInfo.url);
    const previousUrl = this.tabUrls.get(tabId);

    // If navigation happened (new URL or URL changed), clear manual override and re-organize
    const hasNavigated =
      Boolean(changeInfo.url) ||
      Boolean(currentUrl && previousUrl && currentUrl !== previousUrl);

    if (hasNavigated) {
      const newUrl = currentUrl!;
      this.tabUrls.set(tabId, newUrl);
      this.manualOverrides.delete(tabId);
      this.clearPendingFallback(tabId);
      await this.organizeTab({
        ...tab,
        url: newUrl,
        status: changeInfo.status ?? tab.status,
      });
      return;
    }

    // If a tab finished loading while waiting for a deferred fallback decision, resolve now
    if (changeInfo.status === 'complete' && this.pendingFallbackTimers.has(tabId)) {
      this.clearPendingFallback(tabId);
      await this.organizeTab({ ...tab, status: 'complete' });
      return;
    }

    // If tab's group changed without URL change, check if it was our own action or a user drag
    if (changeInfo.groupId !== undefined && !changeInfo.url) {
      const pendingTarget = this.pendingGroupTargets.get(tabId);
      const isExpectedOwnChange =
        pendingTarget === changeInfo.groupId ||
        (pendingTarget === 'creating' && changeInfo.groupId !== -1);

      if (isExpectedOwnChange) {
        // This was our own programmatic grouping/ungrouping, not a user action.
        // DO NOT delete here: let the timeout clean it up so subsequent
        // onUpdated events for this operation don't falsely trigger manualOverrides.
        return;
      }
      this.clearPendingFallback(tabId);
      this.manualOverrides.add(tabId);
      return;
    }
  };

  public handleTabRemoved = (tabId: number): void => {
    this.manualOverrides.delete(tabId);
    this.tabUrls.delete(tabId);
    this.pendingGroupTargets.delete(tabId);
    const groupTimer = this.pendingGroupTimers.get(tabId);
    if (groupTimer) {
      clearTimeout(groupTimer);
      this.pendingGroupTimers.delete(tabId);
    }
    this.clearPendingFallback(tabId);
  };
}
