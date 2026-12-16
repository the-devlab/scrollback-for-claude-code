import * as crypto from 'crypto';
import * as fs from 'fs';
import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import {
  Exchange,
  ReplyPart,
  PromptSummary,
  firstLine,
  LivePrompt,
  parseSession,
  listSessionFiles,
  loadExchange,
  projectRoots,
  SessionFile,
} from './transcripts';

interface Bookmark {
  id: string; // uuid of the user prompt in the transcript
  sessionId: string;
  file: string;
  timestamp: string;
  prompt: string; // first ~400 chars, for display and as a fallback
  sessionTitle?: string;
  addedAt: number;
}

const STORE_KEY = 'scrollback.bookmarks';

export function activate(context: vscode.ExtensionContext) {
  const store = new BookmarkStore(context);
  const viewer = new ExchangeViewer(context, store);

  // Outside an exchange tab (e.g. from the Command Palette), the bookmark commands open Search Prompts instead.
  // Ctrl+Alt+B is scoped to exchange tabs in package.json: elsewhere it's VS Code's Toggle Secondary Side Bar.
  const activeTab = (want: 'bookmark' | 'unbookmark' | 'toggle') => {
    const b = viewer.activeBookmark();
    if (!b) return want === 'unbookmark' ? undefined : vscode.commands.executeCommand('scrollback.search');
    const on = store.has(b.id);
    if ((want === 'bookmark' && on) || (want === 'unbookmark' && !on)) return undefined;
    return store.toggle(b);
  };
  const updateTabContext = () => {
    const b = viewer.activeBookmark();
    vscode.commands.executeCommand('setContext', 'scrollback.activeTabBookmarked', !!b && store.has(b.id));
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('scrollback.bookmarkActiveTab', () => activeTab('bookmark')),
    vscode.commands.registerCommand('scrollback.unbookmarkActiveTab', () => activeTab('unbookmark')),
    vscode.commands.registerCommand('scrollback.toggleBookmarkActiveTab', () => activeTab('toggle')),
    vscode.window.tabGroups.onDidChangeTabs(updateTabContext),
    vscode.window.tabGroups.onDidChangeTabGroups(updateTabContext),
    store.onDidChange(updateTabContext),
    viewer.onDidNavigate(updateTabContext),
    vscode.commands.registerCommand('scrollback.openExchange', (b: Bookmark, target?: number) =>
      openFromTree(() => viewer.show(b, { target })),
    ),
    vscode.commands.registerCommand('scrollback.clearBookmarks', async () => {
      if (!store.all().length) return;
      const ok = await vscode.window.showWarningMessage('Remove all Claude bookmarks?', { modal: true }, 'Remove All');
      if (ok) store.clear();
    }),
    { dispose: () => viewer.disposeAll() },
  );
  updateTabContext();
  registerSessionView(context, store, viewer);
}

export function deactivate() {}

function config() {
  const c = vscode.workspace.getConfiguration('scrollback');
  return {
    extraFolders: c.get<string[]>('extraProjectFolders', []),
    showTools: c.get<boolean>('showToolCalls', false),
  };
}

// ---------------------------------------------------------------- row clicks vs inline buttons

// VS Code runs a tree row's command on any click in the row, including clicks on its inline
// buttons (bookmark, ⧉, hide). Row opens are therefore delayed a moment, and an inline button cancels them.
let pendingOpen: NodeJS.Timeout | undefined;
let suppressOpenUntil = 0;

function openFromTree(open: () => void) {
  if (Date.now() < suppressOpenUntil) return;
  if (pendingOpen) clearTimeout(pendingOpen);
  pendingOpen = setTimeout(() => {
    pendingOpen = undefined;
    if (Date.now() >= suppressOpenUntil) open();
  }, 150);
}

function inlineButtonClicked() {
  if (pendingOpen) clearTimeout(pendingOpen);
  pendingOpen = undefined;
  suppressOpenUntil = Date.now() + 400;
}

// ---------------------------------------------------------------- floating window

/** Run the first of these command ids that this VS Code has (ids differ between versions). True if one ran. */
async function runFirstAvailable(ids: string[]): Promise<boolean> {
  const available = new Set(await vscode.commands.getCommands(true));
  for (const id of ids) {
    if (!available.has(id)) continue;
    try {
      await vscode.commands.executeCommand(id);
      return true;
    } catch {
      /* try the next name */
    }
  }
  return false;
}

/** Toggles always-on-top for the focused window (VS Code 1.100+). */
const TOGGLE_ON_TOP = ['workbench.action.toggleWindowAlwaysOnTop'];

/**
 * Move the active editor into a floating VS Code window, then try compact mode and (if the setting is on)
 * always-on-top. Returns whether it moved and whether always-on-top was switched on.
 */
async function popOutActiveEditor(): Promise<{ moved: boolean; onTop: boolean }> {
  try {
    await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
  } catch {
    vscode.window.showWarningMessage(
      'Floating windows need VS Code 1.85 or later. You can also right-click the tab and choose "Move into New Window".',
    );
    return { moved: false, onTop: false };
  }
  const c = vscode.workspace.getConfiguration('scrollback');
  await new Promise((r) => setTimeout(r, 300)); // let the floating window take focus
  if (c.get<boolean>('popOutCompact', true)) {
    await runFirstAvailable(['workbench.action.enableCompactAuxiliaryWindow', 'workbench.action.toggleCompactAuxiliaryWindow']);
  }
  let onTop = false;
  if (c.get<boolean>('popOutAlwaysOnTop', false)) {
    onTop = await runFirstAvailable(['workbench.action.setWindowAlwaysOnTop', ...TOGGLE_ON_TOP]);
  }
  return { moved: true, onTop };
}

// ---------------------------------------------------------------- store

class BookmarkStore {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  constructor(private ctx: vscode.ExtensionContext) {}

  all(): Bookmark[] {
    return this.ctx.globalState.get<Bookmark[]>(STORE_KEY, []);
  }
  get(id: string) {
    return this.all().find((b) => b.id === id);
  }
  has(id: string) {
    return this.all().some((b) => b.id === id);
  }
  /** Newest first. */
  add(b: Bookmark) {
    return this.save([{ ...b, addedAt: Date.now() }, ...this.all().filter((x) => x.id !== b.id)]);
  }
  remove(id: string) {
    return this.save(this.all().filter((b) => b.id !== id));
  }
  clear() {
    return this.save([]);
  }
  async toggle(b: Bookmark) {
    const on = !this.has(b.id);
    await (on ? this.add(b) : this.remove(b.id));
    vscode.window.setStatusBarMessage(on ? '$(bookmark) Bookmarked' : '$(bookmark) Bookmark removed', 2000);
  }
  private async save(list: Bookmark[]) {
    await this.ctx.globalState.update(STORE_KEY, list);
    this.emitter.fire();
  }
}

function toBookmark(p: PromptSummary): Bookmark {
  return {
    id: p.uuid,
    sessionId: p.sessionId,
    file: p.file,
    timestamp: p.timestamp,
    prompt: p.prompt.slice(0, 400),
    sessionTitle: p.sessionTitle,
    addedAt: Date.now(),
  };
}

// ---------------------------------------------------------------- adding bookmarks

function workspacePaths(): string[] {
  return (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
}

/** The open workspace's sessions, newest first; with `everywhere`, every project's (Choose Session). */
function recentSessions(limit: number, everywhere = false) {
  const { extraFolders } = config();
  return listSessionFiles(projectRoots(extraFolders), workspacePaths(), everywhere).slice(0, limit);
}

// ---------------------------------------------------------------- search

/**
 * Search Prompts: every prompt in this workspace's sessions (newest session first) plus bookmarks from elsewhere.
 * Matches the prompt and the start of Claude's first reply. Enter opens the exchange; the row button bookmarks it.
 */
function searchPrompts(ctx: vscode.ExtensionContext, store: BookmarkStore, viewer: ExchangeViewer, tree: SessionTree) {
  type Item = vscode.QuickPickItem & { b?: Bookmark };
  const gold = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'bookmark-gold.svg');
  const button = (on: boolean): vscode.QuickInputButton => ({
    iconPath: on ? gold : new vscode.ThemeIcon('bookmark'),
    tooltip: on ? 'Remove Bookmark' : 'Bookmark',
  });
  const separator = (label: string): Item => ({ label, kind: vscode.QuickPickItemKind.Separator });

  const hidden = new Set(tree.hidden());
  const sessions = recentSessions(50).filter((s) => !hidden.has(s.file));
  if (tree.file && !sessions.some((s) => s.file === tree.file)) sessions.unshift({ file: tree.file, mtimeMs: tree.mtime, inWorkspace: false });
  // Current session first, then the rest by start time (their separators show start time).
  const order = (s: SessionFile) => (s.file === tree.file ? Infinity : sessionStartMs(s));
  sessions.sort((a, b) => order(b) - order(a));
  const items: Item[] = [];
  const seen = new Set<string>();
  for (const s of sessions) {
    const prompts = cachedSession(s.file, s.mtimeMs, liveConfig().showTools);
    if (!prompts.length) continue;
    items.push(separator(s.file === tree.file ? 'Current session' : startLabel(prompts[0].timestamp, s.mtimeMs)));
    for (const p of [...prompts].reverse()) {
      seen.add(p.uuid);
      const replies = p.messages.filter((m) => m.kind === 'text');
      items.push({
        label: clip(firstLine(p.prompt), 120),
        description: `${relTime(p.timestamp)} · ${repliesText(replies.length)}`,
        detail: replies[0] ? clip(plainLine(firstLine(replies[0].text)), 140) : undefined,
        b: store.get(p.uuid) ?? toBookmark(p),
        buttons: [button(store.has(p.uuid))],
      });
    }
  }
  const others = store.all().filter((b) => !seen.has(b.id));
  if (others.length) {
    items.push(separator('Other bookmarks'));
    for (const b of others) items.push({ label: clip(firstLine(b.prompt), 120), description: relTime(b.timestamp), b, buttons: [button(true)] });
  }
  if (!items.length) {
    vscode.window.showInformationMessage(
      'No Claude Code sessions found. Transcripts are read from ~/.claude/projects; add other folders in the "Scrollback for Claude Code" settings.',
    );
    return;
  }

  const qp = vscode.window.createQuickPick<Item>();
  qp.title = 'Search prompts';
  qp.placeholder = "Type to search your prompts and Claude's replies. Enter opens the exchange.";
  qp.matchOnDetail = true;
  qp.items = items;
  qp.onDidTriggerItemButton(async (e) => {
    const b = e.item.b!;
    await store.toggle(b);
    const updated = { ...e.item, buttons: [button(store.has(b.id))] };
    qp.items = qp.items.map((i) => (i === e.item ? updated : i));
    qp.activeItems = [updated];
  });
  qp.onDidAccept(() => {
    const b = qp.selectedItems[0]?.b;
    qp.hide();
    if (b) viewer.show(b);
  });
  qp.onDidHide(() => qp.dispose());
  qp.show();
}

// ---------------------------------------------------------------- save as Markdown

const EXPORT_DIR_KEY = 'scrollback.exportDir';

/** One exchange as Markdown. `h` is the heading level of its title ('#' alone, '##' inside a bookmarks file). */
function exchangeMarkdown(b: Bookmark, h: '#' | '##'): string {
  const ex = loadExchange(b.file, b.id, false);
  const prompt = ex?.prompt ?? b.prompt;
  const reply = ex ? ex.reply.map((r) => r.text).join('\n\n') : '_The transcript is no longer available._';
  // absolute dates: "Today" would be wrong when the file is read another day
  const asked = ex?.timestamp || b.timestamp;
  const started = sessionPrompts(b.file)[0]?.timestamp;
  const meta = [
    asked && `Asked ${fullLabel(asked)}`,
    b.sessionTitle && `Session${started ? ` started ${fullLabel(started)}` : ''}: “${b.sessionTitle}”`,
  ];
  return [
    `${h} ${firstLine(prompt)}`,
    `_${meta.filter(Boolean).join(' · ')}_`,
    `${h}# You`,
    prompt,
    `${h}# Claude`,
    reply || '_No reply yet._',
  ].join('\n\n');
}

function fileNameFrom(s: string): string {
  return clip(s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim(), 60).replace(/…$/, '') || 'exchange';
}

/** Ask where to save (starting in the last folder used), write the file, then offer to open it. */
async function saveMarkdown(ctx: vscode.ExtensionContext, fileName: string, content: string) {
  const lastDir = ctx.globalState.get<string>(EXPORT_DIR_KEY);
  const base = lastDir ? vscode.Uri.file(lastDir) : vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
  const uri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.joinPath(base, fileName),
    filters: { Markdown: ['md'] },
    title: 'Save as Markdown',
  });
  if (!uri) return;
  await vscode.workspace.fs.writeFile(uri, Buffer.from(content + '\n', 'utf8'));
  await ctx.globalState.update(EXPORT_DIR_KEY, path.dirname(uri.fsPath));
  const pick = await vscode.window.showInformationMessage(`Saved ${path.basename(uri.fsPath)}`, 'Open', 'Show in Folder');
  if (pick === 'Open') vscode.commands.executeCommand('vscode.open', uri);
  else if (pick === 'Show in Folder') vscode.commands.executeCommand('revealFileInOS', uri);
}

function saveExchangeMarkdown(ctx: vscode.ExtensionContext, b: Bookmark) {
  return saveMarkdown(ctx, `${fileNameFrom(firstLine(b.prompt))}.md`, exchangeMarkdown(b, '#'));
}

function saveBookmarksMarkdown(ctx: vscode.ExtensionContext, store: BookmarkStore) {
  const all = store.all();
  if (!all.length) return vscode.window.showInformationMessage('No bookmarks to save.');
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const body = [`# Scrollback bookmarks`, `_Saved ${dayLabel(now)} ${hhmm(now)} · ${all.length} exchanges_`, ...all.map((b) => exchangeMarkdown(b, '##'))];
  return saveMarkdown(ctx, `scrollback-bookmarks-${date}.md`, body.join('\n\n---\n\n'));
}

// ---------------------------------------------------------------- viewer

interface PanelEntry {
  panel: vscode.WebviewPanel;
  bookmark: Bookmark;
  stopWatch: () => void;
  /** We moved it into a floating window. VS Code can't tell us, so we track it (and `onTop`) ourselves. */
  floating: boolean;
  onTop: boolean;
  /** Its editor column right after the move; if that changes, the tab has left the floating window. */
  floatColumn?: vscode.ViewColumn;
  /** Re-renders the page; `target` scrolls to Claude's nth text reply, -1 to the top. */
  render: (target?: number) => void;
  /**
   * A scroll target the page hasn't confirmed yet. The page is rebuilt whenever the transcript changes (often, while
   * Claude works), so a target is re-sent with every rebuild until the page reports it applied it.
   */
  pendingTarget?: number;
}

// ---------------------------------------------------------------- rating request

const RATING_KEY = 'scrollback.rating'; // { opens: number; asked?: boolean }
const RATING_AFTER = 10;

/**
 * Asks for a rating once, after the 10th exchange opened, so only people who use the extension see it.
 * Whatever the answer (or none), it is never shown again.
 */
function noteExchangeOpened(ctx: vscode.ExtensionContext) {
  const state = ctx.globalState.get<{ opens: number; asked?: boolean }>(RATING_KEY) ?? { opens: 0 };
  if (state.asked) return;
  state.opens++;
  const ask = state.opens >= RATING_AFTER;
  if (ask) state.asked = true;
  void ctx.globalState.update(RATING_KEY, state);
  if (!ask) return;
  // VS Code installs come from the Marketplace; VSCodium, Cursor and others use Open VSX
  const url = vscode.env.appName.startsWith('Visual Studio Code')
    ? 'https://marketplace.visualstudio.com/items?itemName=thedevlab.scrollback-for-claude-code&ssr=false#review-details'
    : 'https://open-vsx.org/extension/thedevlab/scrollback-for-claude-code/reviews';
  void vscode.window
    .showInformationMessage(
      'Finding Scrollback useful? A quick rating helps other Claude Code users find it. This is the only time we’ll ask.',
      'Rate Scrollback',
      'No thanks',
    )
    .then((pick) => {
      if (pick === 'Rate Scrollback') void vscode.env.openExternal(vscode.Uri.parse(url));
    });
}

class ExchangeViewer {
  private panels = new Map<string, PanelEntry>();
  private navigated = new vscode.EventEmitter<void>();
  /** A tab moved to another exchange with Previous/Next. */
  readonly onDidNavigate = this.navigated.event;
  constructor(
    private ctx: vscode.ExtensionContext,
    private store: BookmarkStore,
  ) {
    // keep each page's Bookmark button and tab icon in step with the store
    store.onDidChange(() => {
      for (const [id, { panel }] of this.panels) {
        const on = store.has(id);
        panel.webview.postMessage({ type: 'bookmarkState', on });
        panel.iconPath = this.tabIcon(on);
      }
    });
    ctx.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('scrollback.showToolCalls')) return;
        const on = config().showTools;
        for (const { panel } of this.panels.values()) panel.webview.postMessage({ type: 'toolsState', on });
      }),
    );
  }

  /** Fixed-colour SVGs: tab icons can't use currentColor. The ribbon is gold only while bookmarked. */
  private tabIcon(bookmarked: boolean) {
    const suffix = bookmarked ? '-bookmarked' : '';
    return {
      light: vscode.Uri.joinPath(this.ctx.extensionUri, 'media', `tab-light${suffix}.svg`),
      dark: vscode.Uri.joinPath(this.ctx.extensionUri, 'media', `tab-dark${suffix}.svg`),
    };
  }

  activeBookmark(): Bookmark | undefined {
    for (const { panel, bookmark } of this.panels.values()) if (panel.active) return bookmark;
    return undefined;
  }

  /** Open the exchange in an editor tab. `target` scrolls to Claude's nth text reply. */
  async show(b: Bookmark, opts: { target?: number; floating?: boolean } = {}) {
    noteExchangeOpened(this.ctx);
    const existing = this.panels.get(b.id);
    if (existing) {
      existing.panel.reveal();
      // re-render rather than post a message: a message sent while the page is being rebuilt is lost
      if (opts.target !== undefined) existing.render(opts.target);
    } else {
      const panel = vscode.window.createWebviewPanel(
        'scrollback.exchange',
        clip(firstLine(b.prompt), 40),
        { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
        { enableScripts: true, retainContextWhenHidden: true },
      );
      panel.iconPath = this.tabIcon(this.store.has(b.id));
      const entry: PanelEntry = { panel, bookmark: b, stopWatch: () => {}, floating: false, onTop: false, render: () => {} };
      const cur = () => entry.bookmark; // Previous/Next swap the exchange shown in this tab
      /** `target`: scroll to Claude's nth text reply; -1 starts at the top. Without one, a pending target is kept. */
      const render = (target?: number) => {
        if (target !== undefined) entry.pendingTarget = target;
        target = entry.pendingTarget;
        const b = cur();
        const ex = loadExchange(b.file, b.id, true); // tool lines always rendered; the page shows/hides them
        const prompts = sessionPrompts(b.file);
        const pos = { index: prompts.findIndex((p) => p.uuid === b.id) + 1, total: prompts.length, started: prompts[0]?.timestamp };
        panel.webview.html = renderHtml(panel.webview, b, ex, this.store.has(b.id), entry, config().showTools, pos, target);
      };
      entry.render = render;
      const step = (dir: number) => {
        const prompts = sessionPrompts(cur().file);
        const i = prompts.findIndex((p) => p.uuid === cur().id);
        const next = i < 0 ? undefined : prompts[i + dir];
        if (!next) return;
        const nb = this.store.get(next.uuid) ?? toBookmark(next);
        const open = this.panels.get(nb.id);
        if (open) return open.panel.reveal(); // already open in another tab
        this.panels.delete(cur().id);
        entry.bookmark = nb;
        this.panels.set(nb.id, entry);
        panel.title = clip(firstLine(nb.prompt), 40);
        panel.iconPath = this.tabIcon(this.store.has(nb.id));
        render(-1);
        this.navigated.fire();
      };
      render(opts.target);
      entry.stopWatch = watchFile(b.file, () => render());
      // dragged back, or its floating window closed: it's a normal tab again, so hide "Keep on top"
      panel.onDidChangeViewState(() => {
        if (entry.floating && panel.viewColumn !== undefined && panel.viewColumn !== entry.floatColumn) {
          Object.assign(entry, { floating: false, onTop: false, floatColumn: undefined });
          panel.webview.postMessage({ type: 'windowState', floating: false, onTop: false });
        }
      });
      panel.webview.onDidReceiveMessage(async (m) => {
        if (m?.type === 'setShowTools') {
          await vscode.workspace
            .getConfiguration('scrollback')
            .update('showToolCalls', !!m.on, vscode.ConfigurationTarget.Global);
        } else if (m?.type === 'toggleOnTop') {
          // clicking the button focused this floating window, so the toggle applies to it
          if (!(await runFirstAvailable(TOGGLE_ON_TOP))) {
            vscode.window.showWarningMessage('Keeping a window on top needs VS Code 1.100 or later.');
            return;
          }
          entry.onTop = !entry.onTop;
          panel.webview.postMessage({ type: 'windowState', floating: entry.floating, onTop: entry.onTop });
        } else if (m?.type === 'targetApplied') {
          entry.pendingTarget = undefined;
        } else if (m?.type === 'toggleBookmark') {
          await this.store.toggle(cur());
        } else if (m?.type === 'copyPrompt') {
          const ex = loadExchange(cur().file, cur().id, false);
          await vscode.env.clipboard.writeText(ex?.prompt || cur().prompt);
          vscode.window.setStatusBarMessage('$(copy) Prompt copied', 2000);
        } else if (m?.type === 'copyReply') {
          const ex = loadExchange(cur().file, cur().id, false);
          await vscode.env.clipboard.writeText(markdownToPlain((ex?.reply || []).map((r) => r.text).join('\n\n')));
          vscode.window.setStatusBarMessage('$(copy) Reply copied', 2000);
        } else if (m?.type === 'saveMarkdown') {
          await saveExchangeMarkdown(this.ctx, cur());
        } else if (m?.type === 'prev' || m?.type === 'next') {
          step(m.type === 'next' ? 1 : -1);
        } else if (m?.type === 'openFile' && typeof m.file === 'string') {
          const target = resolveFileLink(m.file, loadExchange(cur().file, cur().id, false)?.cwd);
          if (!target) {
            vscode.window.showWarningMessage(`File not found: ${m.file}`);
            return;
          }
          // beside the exchange in a normal tab; in the main window when the exchange is floating
          const viewColumn = entry.floating ? vscode.ViewColumn.One : vscode.ViewColumn.Beside;
          const selection = target.line ? new vscode.Range(target.line - 1, 0, target.line - 1, 0) : undefined;
          await vscode.window.showTextDocument(vscode.Uri.file(target.file), { viewColumn, preview: true, selection });
        }
      });
      panel.onDidDispose(() => {
        entry.stopWatch();
        this.panels.delete(cur().id);
      });
      this.panels.set(b.id, entry);
    }
    if (opts.floating) {
      const entry = this.panels.get(b.id)!;
      if (entry.floating) return; // already floating; reveal() above brought it forward
      // "Move to new window" moves the active editor, so wait until this tab really is active
      if (!(await waitUntilActive(entry.panel, 2000))) {
        vscode.window.showWarningMessage('Could not open the exchange in a floating window. It is open as a tab instead.');
        return;
      }
      const result = await popOutActiveEditor();
      if (result.moved) {
        entry.floating = true;
        entry.onTop = result.onTop;
        entry.floatColumn = entry.panel.viewColumn;
        entry.panel.webview.postMessage({ type: 'windowState', floating: true, onTop: result.onTop });
      }
    }
  }

  disposeAll() {
    for (const { panel } of this.panels.values()) panel.dispose();
  }
}

/**
 * A file link from a reply or tool step: an absolute path, a file: URL, or a path relative to the session's folder
 * (or failing that, a workspace folder), optionally ending in "#L15" or "#L15-L24". Undefined if the file isn't there.
 */
function resolveFileLink(link: string, cwd: string | undefined): { file: string; line?: number } | undefined {
  const hash = link.indexOf('#');
  let p = hash < 0 ? link : link.slice(0, hash);
  const line = Number(/^L(\d+)/.exec(hash < 0 ? '' : link.slice(hash + 1))?.[1]) || undefined;
  try {
    p = /^file:/i.test(p) ? vscode.Uri.parse(p).fsPath : decodeURIComponent(p);
  } catch {
    /* not URL-encoded: use as written */
  }
  const bases = [cwd, ...workspacePaths()].filter((b): b is string => !!b);
  const candidates = path.isAbsolute(p) ? [p] : bases.map((b) => path.join(b, p));
  const file = candidates.find((c) => fs.existsSync(c));
  return file ? { file, line } : undefined;
}

/** Resolve true once the panel is the active editor, or false after `ms`. */
function waitUntilActive(panel: vscode.WebviewPanel, ms: number): Promise<boolean> {
  if (panel.active) return Promise.resolve(true);
  panel.reveal(undefined, false);
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      sub.dispose();
      // let the workbench finish switching tabs before the move command reads the active editor
      setTimeout(() => resolve(ok), ok ? 50 : 0);
    };
    const sub = panel.onDidChangeViewState((e) => e.webviewPanel.active && done(true));
    const timer = setTimeout(() => done(panel.active), ms);
  });
}

/** Re-render while Claude is still writing the reply. */
function watchFile(file: string, onChange: () => void): () => void {
  let timer: NodeJS.Timeout | undefined;
  const listener = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(onChange, 400);
  };
  try {
    fs.watchFile(file, { interval: 1500 }, listener);
  } catch {
    return () => {};
  }
  return () => {
    if (timer) clearTimeout(timer);
    fs.unwatchFile(file, listener);
  };
}

/** Bookmark ribbon for the exchange page's button: outline when off, gold (via CSS `.on`) when on. */
const RIBBON_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.2 1.5h7.6a.7.7 0 0 1 .7.7v12.3L8 11.6l-4.5 2.9V2.2a.7.7 0 0 1 .7-.7z"/></svg>';

/** Pushpin for the "Keep on top" button. */
const PIN_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 1.5h4l-.6 4 2.6 2.6v1.4H4V8.1l2.6-2.6zM8 9.5V15"/></svg>';

function renderHtml(
  webview: vscode.Webview,
  b: Bookmark,
  ex: Exchange | null,
  bookmarked: boolean,
  win: { floating: boolean; onTop: boolean },
  showTools: boolean,
  pos: { index: number; total: number; started?: string },
  target?: number,
): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const prompt = ex?.prompt ?? b.prompt;
  const toolCount = ex ? ex.reply.filter((r) => r.kind === 'tool').length : 0;
  const when = ex?.timestamp || b.timestamp;
  // a tool step on one file links to it, shown relative to the workspace
  const toolHtml = (r: ReplyPart) =>
    r.file
      ? `<div class="tool">⚙ ${esc(r.tool || '')} · <a href="#" data-file="${esc(r.file)}" title="Open ${esc(r.file)}">${esc(vscode.workspace.asRelativePath(r.file))}</a></div>`
      : `<div class="tool">⚙ ${esc(r.text)}</div>`;
  let textIndex = 0;
  const replyHtml = !ex
    ? `<p class="muted">The original transcript could not be found (it may have been moved or cleaned up). Showing the saved prompt only.</p>`
    : ex.reply.length
      ? ex.reply.map((r) => (r.kind === 'tool' ? toolHtml(r) : `<div class="md" id="t${textIndex++}">${md(r.text)}</div>`)).join('\n')
      : `<p class="muted">No reply yet — this view updates automatically while Claude works.</p>`;
  const nav = pos.index
    ? `<div class="nav">
      <button data-msg="prev" title="Previous prompt (←)"${pos.index <= 1 ? ' disabled' : ''}>‹ Previous</button>
      <span class="pos">${pos.index} / ${pos.total}</span>
      <button data-msg="next" title="Next prompt (→)"${pos.index >= pos.total ? ' disabled' : ''}>Next ›</button>
    </div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 20px 40px; line-height: 1.55; max-width: 900px; }
  header { position: sticky; top: 0; background: var(--vscode-editor-background); padding: 14px 0 10px; border-bottom: 1px solid var(--vscode-panel-border); z-index: 1; }
  h1 { font-size: 1.15em; margin: 0 0 6px; overflow-wrap: anywhere; }
  .meta { color: var(--vscode-descriptionForeground); font-size: .9em; display: flex; flex-direction: column; gap: 1px; overflow-wrap: anywhere; } /* "Asked …" above "Session started …" */
  .actions { margin-top: 10px; display: flex; gap: 8px; flex-wrap: wrap; }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 4px 10px; border-radius: 3px; cursor: pointer; font: inherit; }
  button:hover { filter: brightness(1.1); }
  button:disabled { opacity: .45; cursor: default; filter: none; }
  .nav { margin-left: auto; display: flex; align-items: center; gap: 6px; }
  .pos { color: var(--vscode-descriptionForeground); font-size: .9em; min-width: 4.5em; text-align: center; }
  a { color: var(--vscode-textLink-foreground); text-decoration: none; }
  a:hover { text-decoration: underline; }
  #bm, #top { display: inline-flex; align-items: center; gap: 5px; }
  [hidden] { display: none !important; } /* else the display above beats the hidden attribute */
  #bm svg, #top svg { width: 14px; height: 14px; }
  #bm path, #top path { fill: none; stroke: currentColor; stroke-width: 1.3; stroke-linejoin: round; stroke-linecap: round; }
  #bm.on path { fill: #E8B13A; stroke: #C9921E; }
  #top.on { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 6px; margin-top: 16px; }
  .card-head { display: flex; align-items: center; justify-content: space-between; margin: 10px 14px 0; }
  .tag { padding: 1px 8px; border-radius: 3px; font-size: .78em; font-weight: 600; letter-spacing: .03em; }
  .user .tag { background: var(--vscode-charts-yellow); color: #000; }
  .assistant .tag { background: var(--vscode-scrollback-repliesColor, var(--vscode-charts-green)); color: #000; }
  .body { padding: 6px 14px 12px; overflow-wrap: anywhere; }
  .md { border-radius: 4px; transition: background-color .6s; }
  .md.flash { background: var(--vscode-editor-findMatchHighlightBackground); }
  .tool { font-family: var(--vscode-editor-font-family); font-size: .85em; color: var(--vscode-descriptionForeground); margin: 6px 0; }
  body.hide-tools .tool { display: none; }
  #tools { background: none; color: var(--vscode-textLink-foreground); padding: 0; font-size: .9em; }
  #tools:hover { text-decoration: underline; filter: none; }
  pre { background: var(--vscode-textCodeBlock-background); padding: 10px; border-radius: 4px; overflow-x: auto; }
  code { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background); padding: 0 3px; border-radius: 3px; }
  pre code { background: none; padding: 0; }
  .muted { color: var(--vscode-descriptionForeground); font-style: italic; }
  .plain { white-space: pre-wrap; }
</style></head>
<body${showTools ? '' : ' class="hide-tools"'}>
<header>
  <h1>${esc(firstLine(prompt))}</h1>
  <div class="meta">
    ${when ? `<span>Asked ${esc(startLabel(when, Date.now()))}</span>` : ''}
    ${b.sessionTitle ? `<span title="Session ID: ${esc(b.sessionId)}">Session${pos.started ? ` started ${esc(startLabel(pos.started, Date.now()))}` : ''}: “${esc(b.sessionTitle)}”</span>` : ''}
  </div>
  <div class="actions">
    <button id="bm" data-msg="toggleBookmark"${bookmarked ? ' class="on"' : ''}>${RIBBON_SVG}<span class="bm-label">${bookmarked ? 'Bookmarked' : 'Bookmark'}</span></button>
    <button id="top" data-msg="toggleOnTop" title="Keep this floating window above other windows. Turn it off before taking a screenshot."${win.onTop ? ' class="on"' : ''}${win.floating ? '' : ' hidden'}>${PIN_SVG}<span class="top-label">${win.onTop ? 'On top' : 'Keep on top'}</span></button>
    <button data-msg="copyPrompt">Copy prompt</button>
    <button data-msg="copyReply">Copy reply</button>
    <button data-msg="saveMarkdown" title="Save this exchange as a Markdown file">Save as Markdown</button>
    ${nav}
  </div>
</header>
<section class="card user"><div class="card-head"><span class="tag">YOU</span></div><div class="body plain">${esc(prompt)}</div></section>
<section class="card assistant"><div class="card-head"><span class="tag">CLAUDE</span>${
    toolCount ? `<button id="tools" title="The edits, commands and searches Claude ran while answering"></button>` : ''
  }</div><div class="body">${replyHtml}</div></section>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const state = vscode.getState() || {};
  const target = ${target === undefined ? 'null' : Number(target)};
  // scroll the reply to just below the sticky header, whose height depends on wrapping (title, buttons)
  function go(n, flash = true) {
    if (n === -1) return window.scrollTo(0, 0); // the prompt: top of the page
    const el = document.getElementById('t' + n);
    if (!el) return;
    const header = document.querySelector('header');
    const top = el.getBoundingClientRect().top + window.scrollY - (header ? header.offsetHeight : 0) - 12;
    window.scrollTo(0, Math.max(0, top));
    if (!flash) return;
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1200);
  }
  if (target !== null) {
    // a prompt row, Previous/Next (-1: top) or a reply row; remember it at once so a rebuild doesn't undo it
    const apply = (first) => {
      go(target, first);
      vscode.setState({ scroll: window.scrollY });
    };
    apply(true);
    // When a page is replaced, VS Code puts back the old page's scroll position if the new one is at the top,
    // which undid "go to the top". Apply the target again once VS Code has finished loading the page.
    window.addEventListener('load', () => {
      setTimeout(() => apply(false), 30);
      setTimeout(() => apply(false), 200);
    });
    vscode.postMessage({ type: 'targetApplied' });
  } else if (state.scroll) window.scrollTo(0, state.scroll);
  document.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const btn = e.key === 'ArrowLeft' ? 'prev' : e.key === 'ArrowRight' ? 'next' : '';
    const el = btn && document.querySelector('button[data-msg="' + btn + '"]');
    if (el && !el.disabled) vscode.postMessage({ type: btn });
  });
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[data-file]');
    if (!a) return;
    e.preventDefault();
    vscode.postMessage({ type: 'openFile', file: a.dataset.file });
  });
  window.addEventListener('scroll', () => vscode.setState({ scroll: window.scrollY }));
  function setBookmark(on) {
    const bm = document.getElementById('bm');
    bm.classList.toggle('on', on);
    bm.querySelector('.bm-label').textContent = on ? 'Bookmarked' : 'Bookmark';
  }
  window.addEventListener('message', (e) => {
    if (!e.data) return;
    if (e.data.type === 'bookmarkState') setBookmark(e.data.on);
    else if (e.data.type === 'toolsState') setTools(e.data.on);
    else if (e.data.type === 'windowState') {
      const top = document.getElementById('top');
      top.hidden = !e.data.floating;
      top.classList.toggle('on', e.data.onTop);
      top.querySelector('.top-label').textContent = e.data.onTop ? 'On top' : 'Keep on top';
    }
  });
  const toolsBtn = document.getElementById('tools');
  function setTools(on) {
    document.body.classList.toggle('hide-tools', !on);
    if (toolsBtn) toolsBtn.textContent = on ? 'Hide tool steps' : 'Show tool steps (${toolCount})';
  }
  setTools(${showTools});
  toolsBtn?.addEventListener('click', () => {
    const on = document.body.classList.contains('hide-tools');
    setTools(on);
    vscode.postMessage({ type: 'setShowTools', on });
  });
  document.querySelectorAll('button[data-msg]').forEach(b => b.addEventListener('click', () => vscode.postMessage({ type: b.dataset.msg })));
</script>
</body></html>`;
}

// ---------------------------------------------------------------- helpers

function clip(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function escapeMd(s: string): string {
  return s.replace(/([\\`*_{}\[\]()#+\-.!|<>])/g, '\\$1');
}

/** Small, safe Markdown renderer: code fences, headings, lists, bold, italics, inline code, links shown as text. */
function md(src: string): string {
  const out: string[] = [];
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  let list: 'ul' | 'ol' | null = null;
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) out.push(`<p>${inline(para.join('\n')).replace(/\n/g, '<br>')}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*(```|~~~)/);
    if (fence) {
      flushPara();
      closeList();
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) code.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    const ul = line.match(/^\s*[-*•]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (h) {
      flushPara();
      closeList();
      const level = Math.min(h[1].length + 2, 6);
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
    } else if (ul || ol) {
      flushPara();
      const kind = ul ? 'ul' : 'ol';
      if (list !== kind) {
        closeList();
        out.push(`<${kind}>`);
        list = kind;
      }
      out.push(`<li>${inline((ul || ol)![1])}</li>`);
    } else if (!line.trim()) {
      flushPara();
      closeList();
    } else {
      if (list) closeList();
      para.push(line);
    }
    i++;
  }
  flushPara();
  closeList();
  return out.join('\n');
}

function isWebLink(url: string): boolean {
  return /^(https?|mailto):/i.test(url);
}

function inline(s: string): string {
  const parts = s.split(/(`[^`]+`)/g);
  return parts
    .map((p) => {
      if (p.startsWith('`') && p.endsWith('`') && p.length > 1) return `<code>${esc(p.slice(1, -1))}</code>`;
      return esc(p)
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
        // file links ("app.js", "src/a.ts#L15-L24") open the file; web links show their address
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, text: string, url: string) =>
          isWebLink(url) ? `${text} <span class="muted">(${url})</span>` : `<a href="#" data-file="${url}" title="Open ${url}">${text}</a>`,
        );
    })
    .join('');
}

/** "just now", "5m ago", "3h ago", "2d ago", then a date. Takes an ISO string or epoch ms. */
function relTime(when: string | number): string {
  const t = typeof when === 'number' ? when : Date.parse(when);
  if (!t) return '';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return dayLabel(new Date(t));
}

// ---------------------------------------------------------------- session view (bookmarks + live session)

type Node =
  | { kind: 'bookmarks' }
  | { kind: 'session' }
  | { kind: 'earlier' }
  | { kind: 'oldSession'; file: string; mtimeMs: number }
  | { kind: 'bookmark'; b: Bookmark }
  | { kind: 'day'; key: string; prompts: LivePrompt[]; parentId: string; current: boolean; newest: boolean }
  | { kind: 'prompt'; p: LivePrompt; latest: boolean; parentId: string; current: boolean }
  | {
      kind: 'msg';
      id: string;
      parentId: string;
      text: string;
      timestamp: string;
      tool: boolean;
      textIndex: number; // position among Claude's text replies, used to scroll the exchange tab
      owner: Bookmark;
    };

/** Prompt and bookmark labels are cut to this length so the time and reply count stay visible. */
const LABEL_LEN = 65;
/** Contributed theme colours (package.json), so users can override them in workbench.colorCustomizations. */
const COLOR = {
  bookmarks: new vscode.ThemeColor('scrollback.bookmarksColor'),
  current: new vscode.ThemeColor('scrollback.currentSessionColor'),
  earlier: new vscode.ThemeColor('scrollback.earlierSessionsColor'),
  replies: new vscode.ThemeColor('scrollback.repliesColor'),
};

/** Number of Claude's text replies to a bookmarked prompt, or undefined if its transcript is gone. */
function bookmarkReplyCount(b: Bookmark): number | undefined {
  const p = sessionPrompts(b.file).find((x) => x.uuid === b.id);
  return p ? p.messages.filter((m) => m.kind === 'text').length : undefined;
}

/** When a session started: its first prompt's time, or the file time if that's missing. Sorts sessions by start. */
function sessionStartMs(s: SessionFile): number {
  const t = Date.parse(cachedSession(s.file, s.mtimeMs, liveConfig().showTools)[0]?.timestamp ?? '');
  return Number.isNaN(t) ? s.mtimeMs : t;
}

/** A session's prompts (cached), or [] if the transcript is gone. */
function sessionPrompts(file: string): LivePrompt[] {
  try {
    return cachedSession(file, fs.statSync(file).mtimeMs, liveConfig().showTools);
  } catch {
    return [];
  }
}

function repliesText(n: number) {
  return `${n} repl${n === 1 ? 'y' : 'ies'}`;
}
function promptsText(n: number) {
  return `${n} prompt${n === 1 ? '' : 's'}`;
}

/** Claude's Markdown as plain text for the clipboard. Code blocks are kept as written, minus their fences. */
function markdownToPlain(src: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of src.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    out.push(
      line
        .replace(/^(\s*)#{1,6}\s+/, '$1')
        .replace(/^(\s*)[*•]\s+/, '$1- ')
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text: string, url: string) =>
          !isWebLink(url) || text === url ? text : `${text} (${url})`,
        )
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, '$1$2')
        .replace(/`([^`]+)`/g, '$1'),
    );
  }
  return out.join('\n').trim();
}

/** One line of Markdown as plain text for a tree label. */
function plainLine(s: string): string {
  return s
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(#{1,6}|[-*•]|\d+[.)])\s+/, '')
    .trim();
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Dates and times are formatted by hand, not toLocale*, so they read "Thu 26 Nov 17:29" in every locale.

/** "Thu 26 Nov", plus the year if it isn't this year. */
function dayLabel(d: Date): string {
  const year = d.getFullYear() !== new Date().getFullYear() ? ` ${d.getFullYear()}` : '';
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}${year}`;
}

/** 24-hour "17:29". */
function hhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** "Today", "Yesterday" or "Mon 23 Nov". */
function dayName(d: Date): string {
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (localDayKey(d) === localDayKey(now)) return 'Today';
  if (localDayKey(d) === localDayKey(yesterday)) return 'Yesterday';
  return dayLabel(d);
}

function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** "Sat 5 Dec 16:05" (plus the year if not this year), never "Today": for text read later, like saved Markdown. */
function fullLabel(iso: string): string {
  const d = new Date(iso);
  return `${dayLabel(d)} ${hhmm(d)}`;
}

/** "Today 13:12", "Yesterday 09:40" or "Mon 23 Nov 16:02". Falls back to the file time if there's no timestamp. */
function startLabel(iso: string | undefined, fallbackMs: number): string {
  const d = new Date(iso && Date.parse(iso) ? iso : fallbackMs);
  return `${dayName(d)} ${hhmm(d)}`;
}

const EARLIER_LIMIT = 20;
const HIDDEN_KEY = 'scrollback.hiddenSessions';

/** Parsed sessions, re-parsed only when the file's mtime changes. */
const sessionCache = new Map<string, { mtimeMs: number; showTools: boolean; prompts: LivePrompt[] }>();
function cachedSession(file: string, mtimeMs: number, showTools: boolean): LivePrompt[] {
  const hit = sessionCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs && hit.showTools === showTools) return hit.prompts;
  const prompts = parseSession(file, showTools);
  sessionCache.set(file, { mtimeMs, showTools, prompts });
  return prompts;
}

class SessionTree implements vscode.TreeDataProvider<Node> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  file: string | undefined;
  pinnedFile: string | undefined; // undefined = follow the newest session
  mtime = 0;
  prompts: LivePrompt[] = [];
  private nodes = new Map<string, Node>();
  /** Expand/Collapse All: bumping `gen` changes every row id, so VS Code forgets each row's expanded state. */
  fold: 'auto' | 'expanded' | 'collapsed' = 'auto';
  private gen = 0;

  setFold(fold: 'expanded' | 'collapsed') {
    this.fold = fold;
    this.gen++;
    this.nodes.clear();
    this.emitter.fire();
  }

  constructor(
    private store: BookmarkStore,
    private state: vscode.Memento,
  ) {
    store.onDidChange(() => this.emitter.fire());
  }

  /** Hidden earlier sessions. Our own list: hiding never deletes the transcript. */
  hidden(): string[] {
    return this.state.get<string[]>(HIDDEN_KEY, []);
  }
  async setHidden(file: string, hide: boolean) {
    const rest = this.hidden().filter((f) => f !== file);
    await this.state.update(HIDDEN_KEY, hide ? [...rest, file] : rest);
    this.emitter.fire();
  }

  /**
   * This workspace's sessions other than the one shown as current, without hidden ones.
   * Picks the most recently active (by mtime), then orders them by start time, newest first,
   * because rows are labelled by start time; mtime order put an old session that was resumed
   * later above newer ones.
   */
  earlierSessions() {
    const hidden = new Set(this.hidden());
    return recentSessions(EARLIER_LIMIT * 2 + 1 + hidden.size)
      .filter((s) => s.file !== this.file && !hidden.has(s.file))
      .filter((s) => this.oldPrompts(s.file, s.mtimeMs).length) // skip sessions with no typed prompts
      .slice(0, EARLIER_LIMIT)
      .sort((a, b) => sessionStartMs(b) - sessionStartMs(a));
  }

  /** Re-read the session if it changed. Returns true when the tree was refreshed. */
  poll(force = false): boolean {
    const file = this.pinnedFile ?? recentSessions(1)[0]?.file;
    let mtime = 0;
    try {
      mtime = file ? fs.statSync(file).mtimeMs : 0;
    } catch {
      /* gone */
    }
    if (!force && file === this.file && mtime === this.mtime) return false;
    const before = file === this.file ? this.prompts.length : -1;
    this.file = file;
    this.mtime = mtime;
    this.prompts = file ? parseSession(file, liveConfig().showTools) : [];
    // a new prompt (or a different session) ends Collapse All, so the newest prompt opens again
    if (this.fold === 'collapsed' && this.prompts.length !== before) this.fold = 'auto';
    this.emitter.fire();
    return true;
  }

  /** Claude wrote to the conversation in the last 20 s. Not the file time: opening a session also touches the file. */
  working(): boolean {
    const t = Date.parse(this.prompts[this.prompts.length - 1]?.lastActivity ?? '');
    return Date.now() - t < 20000;
  }

  idOf(n: Node): string {
    switch (n.kind) {
      case 'bookmarks':
        return 'g:bookmarks';
      case 'session':
        return 'g:session';
      case 'earlier':
        return 'g:earlier';
      case 'oldSession':
        return 'o:' + n.file;
      case 'bookmark':
        return `${this.gen}:b:${n.b.id}`;
      case 'day':
        return `${this.gen}:d:${n.parentId}:${n.key}`;
      case 'prompt':
        return `${this.gen}:p:${n.p.uuid}`;
      case 'msg':
        return n.id;
    }
  }

  private keep(n: Node): Node {
    this.nodes.set(this.idOf(n), n);
    return n;
  }

  getChildren(el?: Node): Node[] {
    if (!el) {
      const out: Node[] = [];
      if (this.store.all().length) out.push(this.keep({ kind: 'bookmarks' }));
      if (this.prompts.length) out.push(this.keep({ kind: 'session' }));
      if (this.earlierSessions().length) out.push(this.keep({ kind: 'earlier' }));
      return out;
    }
    switch (el.kind) {
      case 'bookmarks':
        return this.store.all().map((b) => this.keep({ kind: 'bookmark', b }));
      case 'session':
        return this.promptNodes(this.prompts, 'g:session', true);
      case 'earlier':
        return this.earlierSessions().map((s) => this.keep({ kind: 'oldSession', file: s.file, mtimeMs: s.mtimeMs }));
      case 'oldSession':
        return this.promptNodes(this.oldPrompts(el.file, el.mtimeMs), this.idOf(el), false);
      case 'day':
        return this.promptRows(el.prompts, this.idOf(el), el.current);
      case 'prompt': {
        const owner = this.store.get(el.p.uuid) ?? toBookmark(el.p);
        let t = 0;
        return el.p.messages.map((m) =>
          this.keep({
            kind: 'msg',
            id: `${this.gen}:m:p:${m.id}`,
            parentId: this.idOf(el),
            text: m.text,
            timestamp: m.timestamp,
            tool: m.kind === 'tool',
            textIndex: m.kind === 'text' ? t++ : -1,
            owner,
          }),
        );
      }
      case 'bookmark': {
        const ex = loadExchange(el.b.file, el.b.id, false);
        if (!ex) return [];
        return ex.reply
          .filter((r) => r.kind === 'text')
          .map((r, i) =>
            this.keep({
              kind: 'msg',
              id: `${this.gen}:m:b:${el.b.id}:${i}`,
              parentId: this.idOf(el),
              text: r.text,
              timestamp: '',
              tool: false,
              textIndex: i,
              owner: el.b,
            }),
          );
      }
      default:
        return [];
    }
  }

  /** A session's prompts, under one heading per day if the session spans more than one day. */
  private promptNodes(prompts: LivePrompt[], parentId: string, current: boolean): Node[] {
    const byDay = new Map<string, LivePrompt[]>();
    let key = '';
    for (const p of prompts) {
      if (p.timestamp && Date.parse(p.timestamp)) key = localDayKey(new Date(p.timestamp));
      byDay.set(key, [...(byDay.get(key) ?? []), p]); // a prompt without a time joins the previous day
    }
    if (byDay.size <= 1) return this.promptRows(prompts, parentId, current);
    const newestKey = [...byDay.keys()].pop();
    const days = [...byDay].map(([k, ps]) =>
      this.keep({ kind: 'day', key: k, prompts: ps, parentId, current, newest: k === newestKey }),
    );
    return liveConfig().newestFirst ? days.reverse() : days;
  }

  private promptRows(prompts: LivePrompt[], parentId: string, current: boolean): Node[] {
    const last = current ? this.prompts[this.prompts.length - 1] : undefined;
    const list = liveConfig().newestFirst ? [...prompts].reverse() : prompts;
    return list.map((p) => this.keep({ kind: 'prompt', p, latest: p === last, parentId, current }));
  }

  private oldPrompts(file: string, mtimeMs: number): LivePrompt[] {
    return cachedSession(file, mtimeMs, liveConfig().showTools);
  }

  getParent(el: Node): Node | undefined {
    switch (el.kind) {
      case 'bookmark':
        return this.nodes.get('g:bookmarks');
      case 'oldSession':
        return this.nodes.get('g:earlier');
      case 'day':
      case 'prompt':
      case 'msg':
        return this.nodes.get(el.parentId);
      default:
        return undefined;
    }
  }

  getTreeItem(el: Node): vscode.TreeItem {
    const Expanded = vscode.TreeItemCollapsibleState.Expanded;
    const Collapsed = vscode.TreeItemCollapsibleState.Collapsed;
    const None = vscode.TreeItemCollapsibleState.None;

    if (el.kind === 'bookmarks') {
      const item = new vscode.TreeItem('Bookmarks', Expanded);
      item.id = this.idOf(el);
      item.iconPath = new vscode.ThemeIcon('bookmark', COLOR.bookmarks);
      item.description = String(this.store.all().length);
      item.contextValue = 'bookmarksGroup';
      return item;
    }

    if (el.kind === 'session') {
      const title = this.prompts[0]?.sessionTitle || '';
      const item = new vscode.TreeItem(this.pinnedFile ? 'Pinned session' : 'Current session', Expanded);
      item.id = this.idOf(el);
      item.iconPath = new vscode.ThemeIcon(this.pinnedFile ? 'pinned' : 'comment-discussion', COLOR.current);
      item.description = String(this.prompts.length);
      const started = this.prompts[0]?.timestamp ? startLabel(this.prompts[0].timestamp, this.mtime) : '';
      item.tooltip = [promptsText(this.prompts.length), started && `Started ${started}`, title && `First prompt: ${title}`]
        .filter(Boolean)
        .join('\n');
      item.contextValue = 'sessionGroup';
      return item;
    }

    if (el.kind === 'earlier') {
      const item = new vscode.TreeItem('Earlier sessions', Collapsed);
      item.id = this.idOf(el);
      item.iconPath = new vscode.ThemeIcon('history', COLOR.earlier);
      item.description = `${this.earlierSessions().length}/${EARLIER_LIMIT}`;
      item.tooltip = `Shows up to ${EARLIER_LIMIT} of this workspace's most recent sessions. Claude Code deletes transcripts after 30 days by default.`;
      item.contextValue = 'earlierGroup';
      return item;
    }

    if (el.kind === 'oldSession') {
      const prompts = this.oldPrompts(el.file, el.mtimeMs);
      const title = prompts[0]?.sessionTitle || 'Untitled session';
      const started = startLabel(prompts[0]?.timestamp, el.mtimeMs);
      const item = new vscode.TreeItem(started, Collapsed); // named by start time; its first prompt is the first row inside
      item.id = this.idOf(el);
      item.iconPath = new vscode.ThemeIcon('comment-discussion', COLOR.earlier);
      item.description = String(prompts.length);
      item.tooltip = `${title}\n\n${promptsText(prompts.length)}\nStarted ${started}\nLast active ${startLabel(undefined, el.mtimeMs)}`;
      item.contextValue = 'oldSession';
      return item;
    }

    if (el.kind === 'day') {
      const open = this.fold === 'expanded' || (this.fold === 'auto' && el.newest);
      const item = new vscode.TreeItem(dayName(new Date(el.prompts[0].timestamp)), open ? Expanded : Collapsed);
      item.id = this.idOf(el);
      item.iconPath = new vscode.ThemeIcon('calendar', el.current ? COLOR.current : COLOR.earlier);
      item.description = String(el.prompts.length);
      item.tooltip = promptsText(el.prompts.length);
      item.contextValue = 'day';
      return item;
    }

    if (el.kind === 'bookmark') {
      const b = el.b;
      const item = new vscode.TreeItem(clip(firstLine(b.prompt), LABEL_LEN), this.fold === 'expanded' ? Expanded : Collapsed);
      item.id = this.idOf(el);
      item.iconPath = new vscode.ThemeIcon('account', COLOR.bookmarks);
      const replies = bookmarkReplyCount(b);
      item.description = [relTime(b.timestamp), replies === undefined ? '' : repliesText(replies)].filter(Boolean).join(' · ');
      const md = new vscode.MarkdownString();
      md.appendText(clip(b.prompt, 300));
      if (b.sessionTitle) md.appendMarkdown(`\n\n_Session: ${escapeMd(b.sessionTitle)}_`);
      item.tooltip = md;
      item.contextValue = 'bookmark';
      item.command = { command: 'scrollback.openExchange', title: 'Open', arguments: [b, -1] }; // -1: top of the page
      return item;
    }

    if (el.kind === 'prompt') {
      const p = el.p;
      const open = this.fold === 'expanded' || (this.fold === 'auto' && el.latest);
      const item = new vscode.TreeItem(clip(firstLine(p.prompt), LABEL_LEN), open ? Expanded : Collapsed);
      item.id = this.idOf(el);
      const marked = this.store.has(p.uuid);
      const busy = el.latest && this.working();
      const color = marked ? COLOR.bookmarks : el.current ? COLOR.current : COLOR.earlier;
      item.iconPath = new vscode.ThemeIcon(busy ? 'loading~spin' : 'account', color);
      const texts = p.messages.filter((m) => m.kind === 'text').length;
      item.description = [relTime(p.timestamp), repliesText(texts), busy ? 'working…' : '']
        .filter(Boolean)
        .join(' · ');
      const md = new vscode.MarkdownString(undefined, true);
      const total = p.file === this.file ? this.prompts.length : sessionCache.get(p.file)?.prompts.length;
      md.appendMarkdown(
        `**You** · ${p.timestamp ? startLabel(p.timestamp, Date.now()) : ''} · Prompt ${p.index}${total ? ` of ${total}` : ''}\n\n`,
      );
      md.appendText(clip(p.prompt, 3000));
      item.tooltip = md;
      item.contextValue = marked ? 'promptStarred' : 'prompt';
      item.command = {
        command: 'scrollback.openExchange',
        title: 'Open',
        arguments: [this.store.get(p.uuid) ?? toBookmark(p), -1], // -1: top of the page, even if already open
      };
      return item;
    }

    const item = new vscode.TreeItem(clip(el.tool ? firstLine(el.text) : plainLine(firstLine(el.text)), 140), None);
    item.id = el.id;
    item.description = relTime(el.timestamp);
    if (el.tool) {
      item.iconPath = new vscode.ThemeIcon('tools');
      item.tooltip = el.text;
      item.contextValue = 'tool';
    } else {
      item.iconPath = new vscode.ThemeIcon('comment', COLOR.replies);
      const md = new vscode.MarkdownString(undefined, true);
      md.appendMarkdown(`**Claude**${el.timestamp ? ' · ' + startLabel(el.timestamp, Date.now()) : ''}\n\n---\n\n`);
      md.appendMarkdown(clip(el.text, 4000));
      item.tooltip = md;
      item.contextValue = 'message';
      item.command = { command: 'scrollback.openExchange', title: 'Open', arguments: [el.owner, el.textIndex] };
    }
    return item;
  }
}

function liveConfig() {
  const c = vscode.workspace.getConfiguration('scrollback');
  return {
    showTools: c.get<boolean>('live.showToolCalls', false),
    newestFirst: c.get<boolean>('live.newestFirst', true),
    follow: c.get<boolean>('live.followNewest', true),
  };
}

function registerSessionView(context: vscode.ExtensionContext, store: BookmarkStore, viewer: ExchangeViewer) {
  const tree = new SessionTree(store, context.globalState);
  const view = vscode.window.createTreeView('scrollback.live', { treeDataProvider: tree });
  // one title-bar button that flips between Expand All and Collapse All
  const syncFoldButton = () => vscode.commands.executeCommand('setContext', 'scrollback.allExpanded', tree.fold === 'expanded');
  syncFoldButton();
  const refresh = (force = false) => {
    const lastIdBefore = lastMessageId(tree);
    if (!tree.poll(force)) return;
    syncFoldButton();
    const lastAfter = lastMessage(tree);
    // after Collapse All, don't re-open the newest prompt for every reply (a new prompt ends Collapse All)
    if (tree.fold !== 'collapsed' && liveConfig().follow && view.visible && lastAfter && lastMessageId(tree) !== lastIdBefore) {
      setTimeout(() => view.reveal(lastAfter, { select: false, focus: false, expand: true }).then(undefined, () => {}), 50);
    }
  };
  let spinTick = 0;
  const timer = setInterval(() => {
    if (!view.visible) return;
    spinTick++; // every 10th tick after work stops, force a re-render so the spinner clears
    refresh(spinTick % 10 === 0 && !tree.working());
  }, 1500);

  const promptOf = (n: Node): Bookmark | undefined =>
    n.kind === 'bookmark' ? n.b : n.kind === 'prompt' ? store.get(n.p.uuid) ?? toBookmark(n.p) : n.kind === 'msg' ? n.owner : undefined;

  const toggleStar = (n: Node) => {
    inlineButtonClicked();
    const b = promptOf(n);
    if (b) store.toggle(b);
  };

  context.subscriptions.push(
    view,
    { dispose: () => clearInterval(timer) },
    view.onDidChangeVisibility(() => view.visible && refresh(true)),
    // scroll what opened into view; aiming at the 8th child at most keeps the expanded row itself visible
    view.onDidExpandElement((e) => {
      const kids = tree.getChildren(e.element);
      if (!kids.length) return;
      const target = kids[Math.min(kids.length - 1, 7)];
      setTimeout(() => view.reveal(target, { select: false, focus: false }).then(undefined, () => {}), 80);
    }),
    vscode.commands.registerCommand('scrollback.liveRefresh', () => refresh(true)),
    vscode.commands.registerCommand('scrollback.search', () => searchPrompts(context, store, viewer, tree)),
    vscode.commands.registerCommand('scrollback.saveMarkdown', (n: Node) => {
      const b = promptOf(n);
      if (b) saveExchangeMarkdown(context, b);
    }),
    vscode.commands.registerCommand('scrollback.saveBookmarksMarkdown', () => saveBookmarksMarkdown(context, store)),
    vscode.commands.registerCommand('scrollback.hideSession', async (n: Node) => {
      inlineButtonClicked();
      if (n.kind !== 'oldSession') return;
      await tree.setHidden(n.file, true);
      vscode.window.setStatusBarMessage('$(eye-closed) Session hidden. Use "Show Hidden Sessions…" to bring it back.', 4000);
    }),
    vscode.commands.registerCommand('scrollback.showHiddenSessions', async () => {
      const hidden = tree.hidden().filter((f) => fs.existsSync(f));
      if (!hidden.length) {
        vscode.window.showInformationMessage('No hidden sessions.');
        return;
      }
      const items = hidden.map((file) => {
        const prompts = sessionPrompts(file);
        let when = '';
        try {
          when = relTime(fs.statSync(file).mtimeMs);
        } catch {
          /* gone */
        }
        return { label: clip(prompts[0]?.sessionTitle || 'Untitled session', 90), description: `${when} · ${promptsText(prompts.length)}`, file };
      });
      const picks = await vscode.window.showQuickPick(items, {
        title: 'Hidden sessions',
        placeHolder: 'Tick the sessions to show again',
        canPickMany: true,
      });
      for (const p of picks || []) await tree.setHidden(p.file, false);
    }),
    vscode.commands.registerCommand('scrollback.expandAll', () => (tree.setFold('expanded'), syncFoldButton())),
    vscode.commands.registerCommand('scrollback.collapseAll', () => (tree.setFold('collapsed'), syncFoldButton())),
    vscode.commands.registerCommand('scrollback.star', toggleStar),
    vscode.commands.registerCommand('scrollback.unstar', toggleStar),
    vscode.commands.registerCommand('scrollback.copyText', async (n: Node) => {
      const text =
        n.kind === 'msg' ? (n.tool ? n.text : markdownToPlain(n.text)) : n.kind === 'prompt' ? n.p.prompt : n.kind === 'bookmark' ? n.b.prompt : '';
      if (!text) return;
      await vscode.env.clipboard.writeText(text);
      vscode.window.setStatusBarMessage('$(copy) Copied', 2000);
    }),
    vscode.commands.registerCommand('scrollback.openFloating', (n: Node) => {
      inlineButtonClicked();
      const b = promptOf(n);
      if (b) viewer.show(b, { floating: true, target: n.kind === 'msg' ? n.textIndex : undefined });
    }),
    vscode.commands.registerCommand('scrollback.liveChooseSession', async () => {
      // every project's sessions, so you can open one from another project; each shows its project folder
      const sessions = recentSessions(40, true);
      type Pick = vscode.QuickPickItem & { file?: string; follow?: boolean };
      const items: Pick[] = [
        { label: '$(sync) Follow the newest session in this folder', description: 'default', follow: true },
      ];
      for (const s of sessions) {
        const prompts = cachedSession(s.file, s.mtimeMs, liveConfig().showTools);
        if (!prompts.length) continue;
        const project = prompts[0].cwd ? path.basename(prompts[0].cwd) : '';
        items.push({
          label: clip(prompts[0].sessionTitle, 90),
          description: [s.inWorkspace ? 'this folder' : project, promptsText(prompts.length), relTime(s.mtimeMs)]
            .filter(Boolean)
            .join(' · '),
          file: s.file,
        });
      }
      const pick = await vscode.window.showQuickPick(items, { title: 'Show which session?' });
      if (!pick) return;
      tree.pinnedFile = pick.follow ? undefined : pick.file;
      refresh(true);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('scrollback.live') && refresh(true)),
  );
  refresh(true);
}

function lastMessage(tree: SessionTree): Node | undefined {
  const p = tree.prompts[tree.prompts.length - 1];
  const m = p?.messages[p.messages.length - 1];
  if (!p || !m) return undefined;
  // build through the tree so getParent works for reveal()
  const session = tree.getChildren().find((n) => n.kind === 'session');
  if (!session) return undefined;
  let rows = tree.getChildren(session);
  const newestDay = rows.find((n) => n.kind === 'day' && n.newest);
  if (newestDay) rows = tree.getChildren(newestDay);
  const prompt = rows.find((n) => n.kind === 'prompt' && n.p.uuid === p.uuid);
  return prompt ? tree.getChildren(prompt).find((n) => n.kind === 'msg' && n.id.endsWith(':m:p:' + m.id)) : undefined;
}

function lastMessageId(tree: SessionTree): string | undefined {
  const p = tree.prompts[tree.prompts.length - 1];
  return p?.messages[p.messages.length - 1]?.id;
}
