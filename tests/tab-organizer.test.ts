import { TabOrganizer } from '../src/core/tab-organizer';
import { ConfigManager } from '../src/core/config-manager';
import { MockBrowserAdapter } from '../src/adapters/mock-adapter';
import { RuleEngine } from '../src/core/rule-engine';

describe('TabOrganizer', () => {
  let mockAdapter: MockBrowserAdapter;
  let configManager: ConfigManager;
  let organizer: TabOrganizer;

  beforeEach(async () => {
    mockAdapter = new MockBrowserAdapter();
    configManager = new ConfigManager(mockAdapter);
    organizer = new TabOrganizer(mockAdapter, configManager, RuleEngine);

    mockAdapter.windows.set(1, { id: 1, focused: true });

    // Setup initial rules
    await configManager.addRule({
      name: 'GitHub',
      color: 'blue',
      patterns: ['github.com'],
      collapse: { enabled: true, timeoutMs: null },
    });

    await configManager.addRule({
      name: 'Google',
      color: 'red',
      patterns: ['google.com', '*.google.com'],
      collapse: { enabled: true, timeoutMs: 10000 },
    });
  });

  describe('Tab grouping', () => {
    it('creates a new group for matching tab and assigns it', async () => {
      const tab = {
        id: 1,
        windowId: 1,
        url: 'https://github.com/user/repo',
        active: true,
      };
      mockAdapter.tabs.set(1, tab);

      await organizer.organizeTab(tab);

      const updatedTab = await mockAdapter.getTab(1);
      expect(updatedTab.groupId).toBeDefined();
      expect(updatedTab.groupId).not.toBe(-1);

      const group = await mockAdapter.getTabGroup(updatedTab.groupId!);
      expect(group.title).toBe('GitHub');
      expect(group.color).toBe('blue');
    });

    it('reuses existing group in the same window for same rule', async () => {
      const tab1 = { id: 1, windowId: 1, url: 'https://github.com/repo1', active: false };
      const tab2 = { id: 2, windowId: 1, url: 'https://github.com/repo2', active: false };

      mockAdapter.tabs.set(1, tab1);
      mockAdapter.tabs.set(2, tab2);

      await organizer.organizeTab(tab1);
      await organizer.organizeTab(tab2);

      const t1 = await mockAdapter.getTab(1);
      const t2 = await mockAdapter.getTab(2);

      expect(t1.groupId).toBe(t2.groupId);

      const groups = await mockAdapter.queryTabGroups({ windowId: 1 });
      expect(groups.filter((g) => g.title === 'GitHub')).toHaveLength(1);
    });

    it('leaves unmatched tab ungrouped when unmatchedTabBehavior is leave-ungrouped', async () => {
      await configManager.setUnmatchedBehavior('leave-ungrouped');

      const tab = { id: 3, windowId: 1, url: 'https://example.com', active: false };
      mockAdapter.tabs.set(3, tab);

      await organizer.organizeTab(tab);

      const updated = await mockAdapter.getTab(3);
      expect(updated.groupId ?? -1).toBe(-1);
    });

    it('moves unmatched tab to General group when configured', async () => {
      await configManager.setUnmatchedBehavior('general-group');

      const tab = { id: 4, windowId: 1, url: 'https://example.com', active: false };
      mockAdapter.tabs.set(4, tab);

      await organizer.organizeTab(tab);

      const updated = await mockAdapter.getTab(4);
      expect(updated.groupId).toBeDefined();
      expect(updated.groupId).not.toBe(-1);

      const group = await mockAdapter.getTabGroup(updated.groupId!);
      expect(group.title).toBe('General');
      expect(group.color).toBe('grey');
    });

    it('ignores internal browser URLs', async () => {
      const chromeTab = { id: 5, windowId: 1, url: 'chrome://settings', active: false };
      const aboutTab = { id: 6, windowId: 1, url: 'about:blank', active: false };

      mockAdapter.tabs.set(5, chromeTab);
      mockAdapter.tabs.set(6, aboutTab);

      await organizer.organizeTab(chromeTab);
      await organizer.organizeTab(aboutTab);

      expect((await mockAdapter.getTab(5)).groupId ?? -1).toBe(-1);
      expect((await mockAdapter.getTab(6)).groupId ?? -1).toBe(-1);
    });
  });

  describe('Manual overrides', () => {
    it('respects manual user tab moves and stops re-assigning until navigation', async () => {
      const tab = { id: 10, windowId: 1, url: 'https://github.com/myrepo', active: false };
      mockAdapter.tabs.set(10, tab);

      await organizer.organizeTab(tab);
      const originalGroupId = (await mockAdapter.getTab(10)).groupId;

      // Simulate user manually ungrouping or moving the tab
      const ungroupedTab = { ...tab, groupId: -1 };
      mockAdapter.tabs.set(10, ungroupedTab);
      await organizer.handleTabUpdated(10, { groupId: -1 }, ungroupedTab);

      expect(organizer.getManualOverrides().has(10)).toBe(true);

      // Now call organizeTab again with same URL: should NOT re-group
      await organizer.organizeTab(ungroupedTab);
      expect((await mockAdapter.getTab(10)).groupId).toBe(-1);

      // User navigates to a new Google URL: override is cleared and new rule applied
      await organizer.handleTabUpdated(10, { url: 'https://google.com/search' }, tab);

      expect(organizer.getManualOverrides().has(10)).toBe(false);

      const reassignedTab = await mockAdapter.getTab(10);
      expect(reassignedTab.groupId).not.toBe(originalGroupId);
      const newGroup = await mockAdapter.getTabGroup(reassignedTab.groupId!);
      expect(newGroup.title).toBe('Google');
    });

    it('clears manual override when tab is removed', () => {
      organizer.handleTabUpdated(20, { groupId: 5 }, { id: 20, active: false });
      expect(organizer.getManualOverrides().has(20)).toBe(true);

      organizer.handleTabRemoved(20);
      expect(organizer.getManualOverrides().has(20)).toBe(false);
    });

    it('clears manual overrides when organizeAllTabs is invoked', async () => {
      organizer.handleTabUpdated(25, { groupId: 5 }, { id: 25, active: false });
      expect(organizer.getManualOverrides().has(25)).toBe(true);

      mockAdapter.tabs.set(25, { id: 25, windowId: 1, url: 'https://google.com', active: false });
      await organizer.organizeAllTabs(1);

      expect(organizer.getManualOverrides().has(25)).toBe(false);
      const tab = await mockAdapter.getTab(25);
      expect(tab.groupId).toBeDefined();
    });

    it('groups a new tab when navigating from chrome://newtab to matching URL', async () => {
      // 1. Tab created at chrome://newtab
      const initialTab = { id: 30, windowId: 1, url: 'chrome://newtab', active: true };
      mockAdapter.tabs.set(30, initialTab);
      await organizer.handleTabCreated(initialTab);
      expect((await mockAdapter.getTab(30)).groupId ?? -1).toBe(-1);

      // 2. User navigates to google.com (changeInfo contains url or tab contains url)
      const navigatedTab = { id: 30, windowId: 1, url: 'https://google.com', active: true };
      mockAdapter.tabs.set(30, navigatedTab);
      await organizer.handleTabUpdated(30, { url: 'https://google.com' }, navigatedTab);

      const result = await mockAdapter.getTab(30);
      expect(result.groupId).toBeDefined();
      expect(result.groupId).not.toBe(-1);
      const group = await mockAdapter.getTabGroup(result.groupId!);
      expect(group.title).toBe('Google');
    });
  });

  describe('organizeAllTabs and groupOrdering', () => {
    it('organizes all tabs in a window and orders groups alphabetically', async () => {
      await configManager.setGroupOrdering('alphabetical');

      mockAdapter.tabs.set(31, { id: 31, windowId: 1, url: 'https://google.com', active: false });
      mockAdapter.tabs.set(32, { id: 32, windowId: 1, url: 'https://github.com', active: false });

      await organizer.organizeAllTabs(1);

      const tab1 = await mockAdapter.getTab(31);
      const tab2 = await mockAdapter.getTab(32);

      expect(tab1.groupId).toBeDefined();
      expect(tab2.groupId).toBeDefined();

      const groupGoogle = await mockAdapter.getTabGroup(tab1.groupId!);
      const groupGitHub = await mockAdapter.getTabGroup(tab2.groupId!);

      expect(groupGoogle.title).toBe('Google');
      expect(groupGitHub.title).toBe('GitHub');
    });

    it('does not group tabs when extension is disabled', async () => {
      await configManager.setEnabled(false);

      const tab = { id: 40, windowId: 1, url: 'https://github.com', active: false };
      mockAdapter.tabs.set(40, tab);

      await organizer.organizeTab(tab);
      expect((await mockAdapter.getTab(40)).groupId ?? -1).toBe(-1);
    });
  });

  describe('Pinned tabs', () => {
    it('does not group pinned tabs during organizeTab', async () => {
      const tab = { id: 50, windowId: 1, url: 'https://github.com/myrepo', active: false, pinned: true };
      mockAdapter.tabs.set(50, tab);

      await organizer.organizeTab(tab);

      const tabResult = await mockAdapter.getTab(50);
      expect(tabResult.groupId ?? -1).toBe(-1);
    });

    it('skips pinned tabs during organizeAllTabs', async () => {
      mockAdapter.tabs.set(51, { id: 51, windowId: 1, url: 'https://github.com/myrepo', active: false, pinned: true });
      mockAdapter.tabs.set(52, { id: 52, windowId: 1, url: 'https://github.com/myrepo', active: false, pinned: false });

      await organizer.organizeAllTabs(1);

      const tab51 = await mockAdapter.getTab(51);
      const tab52 = await mockAdapter.getTab(52);

      expect(tab51.groupId ?? -1).toBe(-1);
      expect(tab52.groupId).toBeDefined();
      expect(tab52.groupId).not.toBe(-1);
    });

    it('ignores pinned tabs in handleTabCreated', async () => {
      const tab = { id: 53, windowId: 1, url: 'https://google.com', active: false, pinned: true };
      mockAdapter.tabs.set(53, tab);

      await organizer.handleTabCreated(tab);
      expect((await mockAdapter.getTab(53)).groupId ?? -1).toBe(-1);
    });

    it('organizes a tab when it gets unpinned', async () => {
      const tab = { id: 54, windowId: 1, url: 'https://google.com', active: false, pinned: true };
      mockAdapter.tabs.set(54, tab);

      // Tab was pinned: not grouped
      await organizer.handleTabUpdated(54, { pinned: true }, tab);
      expect((await mockAdapter.getTab(54)).groupId ?? -1).toBe(-1);

      // User unpins the tab
      const unpinnedTab = { ...tab, pinned: false };
      mockAdapter.tabs.set(54, unpinnedTab);
      await organizer.handleTabUpdated(54, { pinned: false }, unpinnedTab);

      const result = await mockAdapter.getTab(54);
      expect(result.groupId).toBeDefined();
      expect(result.groupId).not.toBe(-1);
      const group = await mockAdapter.getTabGroup(result.groupId!);
      expect(group.title).toBe('Google');
    });
  });

  describe('Group ordering on creation & organization', () => {
    it('positions newly created group according to manual order instead of leaving it at the end', async () => {
      // Configure manual ordering
      await configManager.setGroupOrdering('manual');

      // Rule 0 is GitHub (order 0), Rule 1 is Google (order 1)
      // First, create Google tab at index 0 (Google group created at index 0)
      const googleTab = { id: 101, windowId: 1, url: 'https://google.com', active: false, index: 0 };
      mockAdapter.tabs.set(101, googleTab);
      await organizer.organizeTab(googleTab);

      const googleGroup = await mockAdapter.getTabGroup((await mockAdapter.getTab(101)).groupId!);
      expect(googleGroup.title).toBe('Google');

      // Now create GitHub tab at index 5 (end of window)
      // GitHub rule has order 0, so GitHub group should be ordered BEFORE Google group!
      const githubTab = { id: 102, windowId: 1, url: 'https://github.com/repo', active: false, index: 5 };
      mockAdapter.tabs.set(102, githubTab);
      await organizer.organizeTab(githubTab);

      const githubGroup = await mockAdapter.getTabGroup((await mockAdapter.getTab(102)).groupId!);
      expect(githubGroup.title).toBe('GitHub');

      // Verify physical tab positions in the window:
      const tab101After = await mockAdapter.getTab(101);
      const tab102After = await mockAdapter.getTab(102);

      // GitHub tab (order 0) must now precede Google tab (order 1)!
      expect(tab102After.index).toBeLessThan(tab101After.index!);
      expect(tab102After.index).toBe(0);
      expect(tab101After.index).toBe(1);
    });

    it('positions newly created groups alphabetically when alphabetical ordering is enabled', async () => {
      await configManager.setGroupOrdering('alphabetical');

      // First create Google tab at index 0
      const googleTab = { id: 201, windowId: 1, url: 'https://google.com', active: false, index: 0 };
      mockAdapter.tabs.set(201, googleTab);
      await organizer.organizeTab(googleTab);

      // Now create GitHub tab at index 3
      // 'GitHub' alphabetically precedes 'Google' (G-i vs G-o)
      const githubTab = { id: 202, windowId: 1, url: 'https://github.com/repo', active: false, index: 3 };
      mockAdapter.tabs.set(202, githubTab);
      await organizer.organizeTab(githubTab);

      const tab201After = await mockAdapter.getTab(201);
      const tab202After = await mockAdapter.getTab(202);

      expect(tab202After.index).toBeLessThan(tab201After.index!);
      expect(tab202After.index).toBe(0);
      expect(tab201After.index).toBe(1);
    });
  });

  describe('Anti-thrash during tab loading & redirects', () => {
    it('does not move an about:blank loading tab in an existing group into General', async () => {
      await configManager.setUnmatchedBehavior('general-group');

      // Existing GitHub group
      mockAdapter.groups.set(10, {
        id: 10,
        windowId: 1,
        title: 'GitHub',
        color: 'blue',
        collapsed: false,
      });

      const groupSpy = jest.spyOn(mockAdapter, 'groupTabs');

      // Link opened in GitHub group starts at about:blank while loading
      const newTab = {
        id: 301,
        windowId: 1,
        groupId: 10,
        openerTabId: 1,
        url: 'about:blank',
        status: 'loading',
        active: false,
      };
      mockAdapter.tabs.set(301, newTab);
      await organizer.handleTabCreated(newTab);

      expect((await mockAdapter.getTab(301)).groupId).toBe(10);
      expect(groupSpy).not.toHaveBeenCalled();

      // Target URL commits (still matches GitHub)
      const loadedTab = { ...newTab, url: 'https://github.com/org/repo', status: 'loading' };
      mockAdapter.tabs.set(301, loadedTab);
      await organizer.handleTabUpdated(301, { url: 'https://github.com/org/repo' }, loadedTab);

      // Zero group moves occurred at any point
      expect((await mockAdapter.getTab(301)).groupId).toBe(10);
      expect(groupSpy).not.toHaveBeenCalled();
    });

    it('prefers pendingUrl over about:blank when tab is created', async () => {
      await configManager.setUnmatchedBehavior('general-group');
      mockAdapter.groups.set(10, {
        id: 10,
        windowId: 1,
        title: 'GitHub',
        color: 'blue',
        collapsed: false,
      });

      const groupSpy = jest.spyOn(mockAdapter, 'groupTabs');
      const tab = {
        id: 302,
        windowId: 1,
        groupId: 10,
        url: 'about:blank',
        pendingUrl: 'https://github.com/myorg/project',
        status: 'loading',
        active: false,
      };
      mockAdapter.tabs.set(302, tab);
      await organizer.handleTabCreated(tab);

      expect((await mockAdapter.getTab(302)).groupId).toBe(10);
      expect(groupSpy).not.toHaveBeenCalled();
    });

    it('defers catch-all fallback while loading so redirects into a matching rule cause zero thrash', async () => {
      await configManager.setUnmatchedBehavior('general-group');
      mockAdapter.groups.set(10, {
        id: 10,
        windowId: 1,
        title: 'GitHub',
        color: 'blue',
        collapsed: false,
      });

      const groupSpy = jest.spyOn(mockAdapter, 'groupTabs');

      // Tab opens in GitHub group via an intermediate redirect URL while loading
      const redirectingTab = {
        id: 303,
        windowId: 1,
        groupId: 10,
        url: 'https://t.co/some-short-link',
        status: 'loading',
        active: false,
      };
      mockAdapter.tabs.set(303, redirectingTab);
      await organizer.handleTabCreated(redirectingTab);

      // Must NOT have been yanked into General while loading
      expect((await mockAdapter.getTab(303)).groupId).toBe(10);
      expect(groupSpy).not.toHaveBeenCalled();

      // Redirect finishes at github.com -> stays in GitHub group with zero moves
      const finalTab = {
        ...redirectingTab,
        url: 'https://github.com/final/repo',
        status: 'complete',
      };
      mockAdapter.tabs.set(303, finalTab);
      await organizer.handleTabUpdated(303, { url: 'https://github.com/final/repo' }, finalTab);

      expect((await mockAdapter.getTab(303)).groupId).toBe(10);
      expect(groupSpy).not.toHaveBeenCalled();
    });

    it('moves a genuinely unmatched loading tab into General once loading completes', async () => {
      await configManager.setUnmatchedBehavior('general-group');
      mockAdapter.groups.set(10, {
        id: 10,
        windowId: 1,
        title: 'GitHub',
        color: 'blue',
        collapsed: false,
      });

      const loadingTab = {
        id: 304,
        windowId: 1,
        groupId: 10,
        url: 'https://random-unmatched-blog.example/post',
        status: 'loading',
        active: false,
      };
      mockAdapter.tabs.set(304, loadingTab);
      await organizer.handleTabCreated(loadingTab);

      // Deferred while loading
      expect((await mockAdapter.getTab(304)).groupId).toBe(10);

      // Load completes -> moves cleanly once to General
      const completedTab = { ...loadingTab, status: 'complete' };
      mockAdapter.tabs.set(304, completedTab);
      await organizer.handleTabUpdated(304, { status: 'complete' }, completedTab);

      const resultTab = await mockAdapter.getTab(304);
      expect(resultTab.groupId).not.toBe(10);
      const group = await mockAdapter.getTabGroup(resultTab.groupId!);
      expect(group.title).toBe('General');
    });

    it('moves a slow-loading unmatched tab into General after settle delay even without complete event', async () => {
      jest.useFakeTimers();
      try {
        await configManager.setUnmatchedBehavior('general-group');
        mockAdapter.groups.set(10, {
          id: 10,
          windowId: 1,
          title: 'GitHub',
          color: 'blue',
          collapsed: false,
        });

        const slowTab = {
          id: 305,
          windowId: 1,
          groupId: 10,
          url: 'https://slow-streaming-site.example/live',
          status: 'loading',
          active: false,
        };
        mockAdapter.tabs.set(305, slowTab);
        await organizer.handleTabCreated(slowTab);
        expect((await mockAdapter.getTab(305)).groupId).toBe(10);

        await jest.advanceTimersByTimeAsync(1600);

        const resultTab = await mockAdapter.getTab(305);
        expect(resultTab.groupId).not.toBe(10);
        const group = await mockAdapter.getTabGroup(resultTab.groupId!);
        expect(group.title).toBe('General');
      } finally {
        organizer.dispose();
        jest.useRealTimers();
      }
    });

    it('serializes concurrent tab grouping to avoid creating duplicate groups', async () => {
      const tabA = { id: 310, windowId: 1, url: 'https://github.com/a', active: false };
      const tabB = { id: 311, windowId: 1, url: 'https://github.com/b', active: false };
      mockAdapter.tabs.set(310, tabA);
      mockAdapter.tabs.set(311, tabB);

      await Promise.all([organizer.organizeTab(tabA), organizer.organizeTab(tabB)]);

      const a = await mockAdapter.getTab(310);
      const b = await mockAdapter.getTab(311);
      expect(a.groupId).toBeDefined();
      expect(a.groupId).toBe(b.groupId);

      const groups = await mockAdapter.queryTabGroups({ windowId: 1 });
      expect(groups.filter((g) => g.title === 'GitHub')).toHaveLength(1);
    });
  });

  describe('Keep new empty tabs in group option', () => {
    it('keeps new empty tabs (chrome://newtab and about:newtab) in their creation group when enabled (default)', async () => {
      await configManager.setUnmatchedBehavior('general-group');
      expect(configManager.getConfig().keepNewTabsInGroup).toBe(true);

      mockAdapter.groups.set(20, {
        id: 20,
        windowId: 1,
        title: 'GitHub',
        color: 'blue',
        collapsed: false,
      });

      const chromeNewTab = { id: 401, windowId: 1, groupId: 20, url: 'chrome://newtab/', active: true };
      const firefoxNewTab = { id: 402, windowId: 1, groupId: 20, url: 'about:newtab', active: true };
      mockAdapter.tabs.set(401, chromeNewTab);
      mockAdapter.tabs.set(402, firefoxNewTab);

      await organizer.handleTabCreated(chromeNewTab);
      await organizer.handleTabCreated(firefoxNewTab);

      expect((await mockAdapter.getTab(401)).groupId).toBe(20);
      expect((await mockAdapter.getTab(402)).groupId).toBe(20);

      // Once user navigates the new tab to Google, it moves into the Google group
      const navigatedTab = { ...firefoxNewTab, url: 'https://google.com/search?q=tabbi' };
      mockAdapter.tabs.set(402, navigatedTab);
      await organizer.handleTabUpdated(402, { url: 'https://google.com/search?q=tabbi' }, navigatedTab);

      const updated = await mockAdapter.getTab(402);
      expect(updated.groupId).not.toBe(20);
      const group = await mockAdapter.getTabGroup(updated.groupId!);
      expect(group.title).toBe('Google');
    });

    it('moves new empty tabs to General when keepNewTabsInGroup is false and Catch-All is enabled', async () => {
      await configManager.setUnmatchedBehavior('general-group');
      await configManager.setKeepNewTabsInGroup(false);

      mockAdapter.groups.set(20, {
        id: 20,
        windowId: 1,
        title: 'GitHub',
        color: 'blue',
        collapsed: false,
      });

      const firefoxNewTab = { id: 403, windowId: 1, groupId: 20, url: 'about:newtab', active: true };
      mockAdapter.tabs.set(403, firefoxNewTab);

      await organizer.handleTabCreated(firefoxNewTab);

      const updated = await mockAdapter.getTab(403);
      expect(updated.groupId).not.toBe(20);
      const group = await mockAdapter.getTabGroup(updated.groupId!);
      expect(group.title).toBe('General');
    });

    it('ungroups new empty tabs without setting manualOverride when keepNewTabsInGroup is false and Catch-All is off', async () => {
      await configManager.setUnmatchedBehavior('leave-ungrouped');
      await configManager.setKeepNewTabsInGroup(false);

      mockAdapter.groups.set(20, {
        id: 20,
        windowId: 1,
        title: 'GitHub',
        color: 'blue',
        collapsed: false,
      });

      const chromeNewTab = { id: 404, windowId: 1, groupId: 20, url: 'chrome://newtab/', active: true };
      mockAdapter.tabs.set(404, chromeNewTab);

      await organizer.handleTabCreated(chromeNewTab);
      expect((await mockAdapter.getTab(404)).groupId).toBe(-1);

      // Browser fires groupId: -1 update for our programmatic ungroup -> must NOT set manualOverride
      const ungroupedTab = { ...chromeNewTab, groupId: -1 };
      await organizer.handleTabUpdated(404, { groupId: -1 }, ungroupedTab);
      expect(organizer.getManualOverrides().has(404)).toBe(false);

      // Navigating to Google still auto-groups it cleanly
      const navigatedTab = { ...ungroupedTab, url: 'https://google.com' };
      mockAdapter.tabs.set(404, navigatedTab);
      await organizer.handleTabUpdated(404, { url: 'https://google.com' }, navigatedTab);

      const group = await mockAdapter.getTabGroup((await mockAdapter.getTab(404)).groupId!);
      expect(group.title).toBe('Google');
    });

    it('always ignores non-new-tab internal browser URLs even when Catch-All is enabled and keepNewTabsInGroup is false', async () => {
      await configManager.setUnmatchedBehavior('general-group');
      await configManager.setKeepNewTabsInGroup(false);

      const internalTabs = [
        { id: 410, windowId: 1, url: 'about:config', active: false },
        { id: 411, windowId: 1, url: 'about:preferences', active: false },
        { id: 412, windowId: 1, url: 'chrome://settings', active: false },
        { id: 413, windowId: 1, url: 'moz-extension://abc-123/options.html', active: false },
      ];

      for (const tab of internalTabs) {
        mockAdapter.tabs.set(tab.id, tab);
        await organizer.organizeTab(tab);
        expect((await mockAdapter.getTab(tab.id)).groupId ?? -1).toBe(-1);
      }
    });
  });
});
