/**
 * Playwright browser for the MCP server: one current page, an isolated world per page, page
 * dialogs handled on the trusted side (their text is page-written and never reaches the agent).
 *
 * The current page is the page the agent reads. It never changes on its own: a new page becomes
 * current only when an agent click, type or select opened it as a popup from the current page's
 * main frame (see settle()). Every other new page (a popup an ad frame or a timer opened, a second
 * popup of the same action, a popup after the action settled) is closed and logged on the trusted
 * side, so a page cannot put a document of its choosing in front of the agent.
 */
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { TrustedLog } from "./log.js";
import { IsolatedWorld } from "./world.js";

export interface BrowserOptions {
  headless?: boolean;
  /** Attach to a running Chromium (e.g. http://localhost:9222) instead of launching one. */
  cdpEndpoint?: string;
  viewport?: { width: number; height: number };
}

export interface SettleOptions {
  /** Time to let the page update after the action. Default 250 ms. */
  quietMs?: number;
  /**
   * The action is an agent click, type or select: a popup it opens from the page's main frame
   * becomes the current page. Without this, every popup is closed.
   */
  adoptPopup?: boolean;
}

export interface SettleResult {
  /** The action opened a popup, which is now the current page: its origin, formatted by this library. */
  newTab?: string;
}

/** An agent action in progress, during which one main-frame popup of `page` may be adopted. */
interface AdoptWindow {
  page: Page;
  decisions: Promise<void>[];
  adopted?: Page;
  /** The action settled: popups that show up later are closed. */
  done?: boolean;
}

interface TargetIds {
  targetId: string;
  openerId?: string;
  openerFrameId?: string;
}

const MAX_ORIGIN_CHARS = 120;

/** "https://shop.example", or the scheme alone for a URL without an origin ("about:blank", "data:"). */
export function originOf(url: string): string {
  try {
    const u = new URL(url);
    if (u.origin !== "null") return u.origin.length > MAX_ORIGIN_CHARS ? `${u.origin.slice(0, MAX_ORIGIN_CHARS)}…` : u.origin;
    if (u.href === "about:blank") return "about:blank";
    return /^[a-z][a-z0-9+.-]{0,30}:$/i.test(u.protocol) ? u.protocol : "(unknown origin)";
  } catch {
    return "(unknown origin)";
  }
}

export class BrowserController {
  private browser: Browser | undefined;
  private context: BrowserContext | undefined;
  private current: Page | undefined;
  private starting: Promise<Page> | undefined;
  private readonly worlds = new WeakMap<Page, IsolatedWorld>();
  private readonly attached = new WeakSet<Page>();
  /** Pages the agent has been on: the first page and adopted popups, oldest first. */
  private known: Page[] = [];
  private readonly targetIds = new WeakMap<Page, Promise<string>>();
  private adoptWindow: AdoptWindow | undefined;
  private creatingOwnPage = 0;

  constructor(
    private readonly options: BrowserOptions,
    private readonly bundleSource: () => string,
    private readonly log: TrustedLog,
  ) {}

  /** The current page, launching or attaching on first use. */
  async page(): Promise<Page> {
    if (this.current && !this.current.isClosed()) return this.current;
    if (this.context) {
      // Back to the last page the agent was on (an adopted popup closed itself), never to a page it did not open.
      this.known = this.known.filter((p) => !p.isClosed());
      this.current = this.known.at(-1) ?? (await this.newOwnPage());
      return this.current;
    }
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  world(page: Page): IsolatedWorld {
    let world = this.worlds.get(page);
    if (!world) {
      world = new IsolatedWorld(page, this.bundleSource());
      this.worlds.set(page, world);
    }
    return world;
  }

  /**
   * Run an action that may navigate or change the page, then wait for it to settle: if a main-frame
   * navigation started, wait for the new document; otherwise give the page a moment to update.
   * With adoptPopup, the first popup the page's main frame opens during the action becomes the
   * current page (and is reported in the result); every other new page is closed.
   */
  async settle(page: Page, action: () => Promise<void>, options: SettleOptions = {}): Promise<SettleResult> {
    const quietMs = options.quietMs ?? 250;
    let navigating = false;
    const onRequest = (request: import("playwright").Request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigating = true;
    };
    const onNavigated = (frame: import("playwright").Frame) => {
      if (frame === page.mainFrame()) navigating = true;
    };
    const window: AdoptWindow | undefined = options.adoptPopup ? { page, decisions: [] } : undefined;
    page.on("request", onRequest);
    page.on("framenavigated", onNavigated);
    if (window) this.adoptWindow = window;
    try {
      await action();
      // A plain timer: the action may have closed the page (a tab that closes itself).
      await new Promise((resolve) => setTimeout(resolve, quietMs));
      if (navigating && !page.isClosed()) {
        await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
        await page.waitForLoadState("load", { timeout: 5_000 }).catch(() => {});
      }
    } catch (error) {
      // The action failed: a popup it opened is not adopted.
      if (window) void this.closeAdopted(window, "the action failed");
      throw error;
    } finally {
      page.off("request", onRequest);
      page.off("framenavigated", onNavigated);
      if (window && this.adoptWindow === window) this.adoptWindow = undefined;
    }
    if (!window) return {};
    await waitAll(window.decisions, 5_000);
    window.done = true;
    const popup = window.adopted;
    if (!popup || popup.isClosed()) return {};
    await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
    await popup.waitForLoadState("load", { timeout: 5_000 }).catch(() => {});
    if (popup.isClosed()) return {};
    this.current = popup;
    this.known.push(popup);
    this.log.write({ type: "popup_adopted", url: popup.url(), opener: page.url() });
    return { newTab: originOf(popup.url()) };
  }

  async close(): Promise<void> {
    const browser = this.browser;
    this.browser = undefined;
    this.context = undefined;
    this.current = undefined;
    this.known = [];
    this.adoptWindow = undefined;
    // For a browser attached with --cdp-endpoint, close() only disconnects and leaves it running.
    await browser?.close().catch(() => {});
  }

  private async start(): Promise<Page> {
    const viewport = this.options.viewport ?? { width: 1280, height: 900 };
    if (this.options.cdpEndpoint) {
      this.browser = await chromium.connectOverCDP(this.options.cdpEndpoint);
      this.context = this.browser.contexts()[0] ?? (await this.browser.newContext({ viewport }));
    } else {
      // Playwright passes --disable-popup-blocking by default: keep Chromium's popup blocker on
      // (it is active in headed mode and in full Chromium; the headless shell has none).
      this.browser = await chromium.launch({
        headless: this.options.headless ?? true,
        ignoreDefaultArgs: ["--disable-popup-blocking"],
      });
      this.context = await this.browser.newContext({ viewport });
    }
    this.context.on("page", (opened) => this.onPage(opened));
    const existing = this.context.pages().at(-1);
    const page = existing ?? (await this.newOwnPage());
    if (existing) this.track(existing);
    this.current = page;
    this.log.write({
      type: "browser_started",
      mode: this.options.cdpEndpoint ? "cdp" : this.options.headless === false ? "headed" : "headless",
    });
    return page;
  }

  private async newOwnPage(): Promise<Page> {
    if (!this.context) throw new Error("no browser context");
    this.creatingOwnPage++;
    try {
      const page = await this.context.newPage();
      this.track(page);
      return page;
    } finally {
      this.creatingOwnPage--;
    }
  }

  /** A page the agent may be on: dialogs handled, world disposed on close. */
  private track(page: Page): void {
    this.attach(page);
    if (!this.known.includes(page)) this.known.push(page);
  }

  private onPage(opened: Page): void {
    // Read synchronously: the window that is open when the page appears is the one it may join.
    const window = this.adoptWindow;
    const own = this.creatingOwnPage > 0;
    const decision = this.decide(opened, window, own).catch((error: unknown) => {
      this.log.write({ type: "page_error", url: opened.url(), error: String(error) });
      if (window?.adopted === opened) delete window.adopted;
      if (!this.known.includes(opened)) void opened.close().catch(() => {});
    });
    window?.decisions.push(decision);
  }

  private async decide(opened: Page, window: AdoptWindow | undefined, own: boolean): Promise<void> {
    const url = opened.url();
    let ids: TargetIds | undefined;
    try {
      ids = await this.targetInfo(opened);
    } catch {
      // Closed already, or the target cannot be inspected: treated as a page with an unknown opener.
    }
    if (!ids?.openerId) {
      if (own) return;
      // No opener: a tab the user opened in an attached browser, or one the browser opened itself.
      // It never becomes current. In a browser this server launched, nothing else should open one.
      if (this.options.cdpEndpoint) {
        this.log.write({ type: "page_ignored", url, reason: "opened without an opener (not by the agent's page)" });
        return;
      }
      await this.closePage(opened, url, "opened without an opener");
      return;
    }
    const opener = await this.knownByTargetId(ids.openerId);
    if (!opener) {
      // Opened from a page the agent was never on (a user's own tab in an attached browser).
      if (this.options.cdpEndpoint) {
        this.log.write({ type: "page_ignored", url, reason: "opened by a page the agent is not using" });
        return;
      }
      await this.closePage(opened, url, "opened by a page the agent is not using");
      return;
    }
    let reason: string | undefined;
    if (!window) reason = "not opened during an agent click, type or select";
    else if (window.page !== opener) reason = "opened by a page other than the one the agent acted on";
    else if (!ids.openerFrameId || ids.openerFrameId !== (await this.mainFrameId(opener))) reason = "opened by a frame, not the page's main frame";
    else if (window.done) reason = "opened after the agent's action settled";
    else if (window.adopted) reason = "the action already opened a popup";
    if (reason || !window) {
      await this.closePage(opened, url, reason ?? "not adopted", opener.url());
      return;
    }
    window.adopted = opened;
    this.attach(opened);
  }

  private async closeAdopted(window: AdoptWindow, reason: string): Promise<void> {
    window.done = true;
    await waitAll(window.decisions, 5_000);
    const popup = window.adopted;
    delete window.adopted;
    if (popup && !this.known.includes(popup)) await this.closePage(popup, popup.url(), reason);
  }

  private async closePage(page: Page, url: string, reason: string, opener?: string): Promise<void> {
    // The URL and opener are page-chosen: trusted log only.
    this.log.write({ type: "popup_closed", url, reason, ...(opener !== undefined ? { opener } : {}) });
    await page.close().catch(() => {});
  }

  private async targetInfo(page: Page): Promise<TargetIds> {
    const cdp = await page.context().newCDPSession(page);
    try {
      const { targetInfo } = await cdp.send("Target.getTargetInfo");
      return {
        targetId: targetInfo.targetId,
        ...(targetInfo.openerId ? { openerId: targetInfo.openerId } : {}),
        ...(targetInfo.openerFrameId ? { openerFrameId: targetInfo.openerFrameId } : {}),
      };
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  private targetIdOf(page: Page): Promise<string> {
    let id = this.targetIds.get(page);
    if (!id) {
      id = this.targetInfo(page).then((t) => t.targetId);
      id.catch(() => this.targetIds.delete(page));
      this.targetIds.set(page, id);
    }
    return id;
  }

  private async knownByTargetId(targetId: string): Promise<Page | undefined> {
    for (const page of this.known) {
      if (page.isClosed()) continue;
      const id = await this.targetIdOf(page).catch(() => undefined);
      if (id === targetId) return page;
    }
    return undefined;
  }

  private async mainFrameId(page: Page): Promise<string> {
    const cdp = await page.context().newCDPSession(page);
    try {
      const { frameTree } = await cdp.send("Page.getFrameTree");
      return frameTree.frame.id;
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  private attach(page: Page): void {
    if (this.attached.has(page)) return;
    this.attached.add(page);
    page.on("dialog", (dialog) => {
      // Dialog text is written by the page: record it on the trusted side only.
      this.log.write({ type: "dialog", kind: dialog.type(), message: dialog.message(), url: page.url() });
      const accept = dialog.type() === "alert" || dialog.type() === "beforeunload";
      (accept ? dialog.accept() : dialog.dismiss()).catch(() => {});
    });
    page.on("close", () => {
      if (this.current === page) this.current = undefined;
      void this.worlds.get(page)?.dispose();
    });
  }
}

/** Wait for every promise (they never reject), at most `ms`. */
async function waitAll(promises: Promise<void>[], ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(promises),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}
