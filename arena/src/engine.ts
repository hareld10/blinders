/**
 * The one place the arena imports blinders' runtime from. Everything else imports from here.
 */
export { maskDom, mask, createSession, createMockReader } from "blinders";
export type { MaskDomResult } from "blinders";
