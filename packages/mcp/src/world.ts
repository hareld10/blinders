/**
 * A CDP isolated world on a page's main frame, with the Blinders IIFE bundle loaded in it.
 *
 * Masking never runs in the page's main world: a page can replace Element.prototype methods,
 * JSON.stringify, Map and so on there. An isolated world shares the DOM but not the JavaScript
 * globals, so the page cannot tamper with the code that decides what the agent sees.
 *
 * The world is destroyed on every cross-document navigation; it is recreated on the next call.
 *
 * Closed shadow roots are invisible to page JavaScript, this world included (el.shadowRoot is null).
 * Before each snapshot, CDP lists them (DOM.getDocument with pierce) and resolves each closed root
 * and its host into this world, where the runtime hands maskDom a shadowRoot getter that returns
 * them. Content a component renders through a closed root is masked like any other.
 */
import type { CDPSession, Page } from "playwright";
import type { MaskOptions, MaskResult } from "blinders";
import { WORLD_RUNTIME } from "./world-runtime.js";

export const WORLD_NAME = "blinders";

export type WorldError =
  | "no-snapshot"
  | "unknown-ref"
  | "stale"
  | "not-visible"
  | "outside-viewport"
  | "covered"
  | "not-editable"
  | "not-focusable"
  | "disabled"
  | "not-select"
  | "no-option";

export interface WorldFailure {
  error: WorldError;
  /** "untrusted#3" or "element". */
  coveredBy?: string;
}

export type BoxResult = { x: number; y: number } | WorldFailure;
export type FocusResult = { ok: true } | WorldFailure;
/** value and label are page-written: for the trusted log only, never for the agent. */
export type SelectResult = { ok: true; value: string; label: string } | WorldFailure;

export class WorldEvalError extends Error {}

export class IsolatedWorld {
  private cdp: CDPSession | undefined;
  private contextId: number | undefined;
  private creating: Promise<number> | undefined;

  constructor(
    private readonly page: Page,
    private readonly bundleSource: string,
  ) {}

  /** Mask the current document inside the isolated world. The ref map stays in the world. */
  async snapshot(options: MaskOptions = {}): Promise<MaskResult> {
    return this.call<MaskResult>(`globalThis.__blindersAgent.snapshot(${JSON.stringify(options)})`, (contextId) =>
      this.registerClosedRoots(contextId),
    );
  }

  async box(ref: string): Promise<BoxResult> {
    return this.call<BoxResult>(`globalThis.__blindersAgent.box(${JSON.stringify(ref)})`);
  }

  async focus(ref: string): Promise<FocusResult> {
    return this.call<FocusResult>(`globalThis.__blindersAgent.focus(${JSON.stringify(ref)})`);
  }

  async select(ref: string, value: string): Promise<SelectResult> {
    return this.call<SelectResult>(
      `globalThis.__blindersAgent.select(${JSON.stringify(ref)}, ${JSON.stringify(value)})`,
    );
  }

  /** Forget the current world (after a navigation). The next call creates a new one. */
  invalidate(): void {
    this.contextId = undefined;
    this.creating = undefined;
  }

  async dispose(): Promise<void> {
    this.invalidate();
    const cdp = this.cdp;
    this.cdp = undefined;
    if (cdp) await cdp.detach().catch(() => {});
  }

  /** Evaluate an expression in the world and return its value (serialized by the inspector, not by page JSON). */
  async call<T>(expression: string, before?: (contextId: number) => Promise<void>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const contextId = await this.ensure();
      try {
        if (before) await before(contextId);
        return await this.evaluate<T>(contextId, expression);
      } catch (error) {
        if (attempt < 2 && isContextGone(error)) {
          if (this.contextId === contextId) this.invalidate();
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Hand every closed shadow root of the main document (and its host) to the world. A failure fails
   * the snapshot: masking without them would show what a closed root slots into a review as trusted.
   */
  private async registerClosedRoots(contextId: number): Promise<void> {
    const cdp = await this.session();
    const group = "blinders-closed-roots";
    try {
      let pairs: [number, number][];
      try {
        const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
        pairs = closedRootPairs(root);
      } catch (error) {
        if (isContextGone(error)) throw error;
        throw new WorldEvalError(`closed shadow roots could not be listed: ${String(error).split("\n")[0]}`);
      }
      await this.evaluate(contextId, "globalThis.__blindersAgent.resetClosedRoots()");
      if (pairs.length === 0) return;
      const resolve = async (backendNodeId: number): Promise<string | undefined> => {
        try {
          const { object } = await cdp.send("DOM.resolveNode", { backendNodeId, executionContextId: contextId, objectGroup: group });
          return object.objectId;
        } catch (error) {
          // A node removed since DOM.getDocument is skipped; a destroyed world is retried by call().
          if (isContextGone(error)) throw error;
          return undefined;
        }
      };
      const api = await cdp.send("Runtime.evaluate", { expression: "globalThis.__blindersAgent", contextId, objectGroup: group, silent: true });
      if (!api.result.objectId) throw new WorldEvalError("isolated world has no agent runtime");
      for (let i = 0; i < pairs.length; i += CLOSED_ROOT_CHUNK) {
        const chunk = await Promise.all(
          pairs.slice(i, i + CLOSED_ROOT_CHUNK).map(async ([host, root]) => [await resolve(host), await resolve(root)] as const),
        );
        const args = chunk.filter(([h, r]) => h && r).flatMap(([h, r]) => [{ objectId: h! }, { objectId: r! }]);
        if (args.length === 0) continue;
        const response = await cdp.send("Runtime.callFunctionOn", {
          objectId: api.result.objectId,
          functionDeclaration: "function () { return this.addClosedRoots.apply(this, arguments); }",
          arguments: args,
          returnByValue: true,
          silent: true,
        });
        if (response.exceptionDetails) throw new WorldEvalError("closed shadow roots could not be registered");
      }
    } finally {
      await cdp.send("Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => {});
      // DOM.getDocument turned on DOM change events for this session: turn them off again.
      await cdp.send("DOM.disable").catch(() => {});
    }
  }

  private async session(): Promise<CDPSession> {
    if (this.cdp) return this.cdp;
    const cdp = await this.page.context().newCDPSession(this.page);
    await cdp.send("Page.enable");
    cdp.on("Page.frameNavigated", (event) => {
      if (!event.frame.parentId) this.invalidate();
    });
    this.cdp = cdp;
    return cdp;
  }

  private ensure(): Promise<number> {
    if (this.contextId !== undefined) return Promise.resolve(this.contextId);
    if (!this.creating) {
      const creating = this.create().then(
        (id) => {
          if (this.creating === creating) this.contextId = id;
          return id;
        },
        (error: unknown) => {
          if (this.creating === creating) this.creating = undefined;
          throw error;
        },
      );
      this.creating = creating;
    }
    return this.creating;
  }

  private async create(): Promise<number> {
    const cdp = await this.session();
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: WORLD_NAME,
      grantUniveralAccess: false,
    });
    await this.evaluate(executionContextId, this.bundleSource, false);
    const status = await this.evaluate<string>(executionContextId, WORLD_RUNTIME);
    if (status !== "ready") throw new WorldEvalError(`isolated world setup failed: ${status}`);
    return executionContextId;
  }

  private async evaluate<T>(contextId: number, expression: string, returnByValue = true): Promise<T> {
    const cdp = await this.session();
    const response = await cdp.send("Runtime.evaluate", {
      expression,
      contextId,
      returnByValue,
      awaitPromise: false,
      silent: true,
    });
    if (response.exceptionDetails) {
      const description = response.exceptionDetails.exception?.description ?? response.exceptionDetails.text;
      throw new WorldEvalError(description.split("\n")[0] ?? "evaluation failed");
    }
    return response.result.value as T;
  }
}

const CLOSED_ROOT_CHUNK = 500;

/** The part of a CDP DOM.Node read here. contentDocument and templateContent are deliberately not walked. */
interface DomNode {
  backendNodeId: number;
  children?: DomNode[];
  shadowRoots?: DomNode[];
  shadowRootType?: string;
}

/**
 * [host, closed root] backend node ids in a DOM.getDocument(pierce) tree, nested roots included.
 * Frame documents are skipped (the mask hides every iframe whole); so are template contents and
 * user-agent roots (form controls, media).
 */
export function closedRootPairs(root: DomNode): [number, number][] {
  const pairs: [number, number][] = [];
  const stack: DomNode[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    for (const shadow of node.shadowRoots ?? []) {
      if (shadow.shadowRootType === "closed") pairs.push([node.backendNodeId, shadow.backendNodeId]);
      stack.push(shadow);
    }
    for (const child of node.children ?? []) stack.push(child);
  }
  return pairs;
}

function isContextGone(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Cannot find context|Execution context was destroyed|Cannot find default execution context|No frame with given id|Inspected target navigated/i.test(
    message,
  );
}
