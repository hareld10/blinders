/**
 * @blinders/mcp: an MCP server that gives any MCP client a masked browser.
 *
 *   import { createBlindersServer } from "@blinders/mcp";
 *   const { server } = createBlindersServer({ readerKind: "kev", logFile: "blinders.jsonl" });
 *   await server.connect(transport);
 */
export {
  createBlindersServer,
  SERVER_NAME,
  SERVER_VERSION,
  type BlindersServer,
  type BlindersServerOptions,
} from "./server.js";
export { BrowserController, type BrowserOptions } from "./browser.js";
export { IsolatedWorld, WORLD_NAME, type BoxResult, type FocusResult, type SelectResult } from "./world.js";
export { TrustedLog, type TrustedEvent } from "./log.js";
export { createLazyReader, createReader, describeReader, findModelDir, type ReaderInfo, type ReaderKind } from "./reader.js";
export { loadBundle, resolveBundlePath, BundleNotFoundError } from "./bundle.js";
export { formatSnapshot } from "./format.js";
export { parseCli, USAGE } from "./args.js";
