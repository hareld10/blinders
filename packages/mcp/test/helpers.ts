import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { createBlindersServer, type BlindersServer, type BlindersServerOptions } from "../src/server.js";
import { CANARIES } from "./fixtures/shop.js";

export interface Harness {
  client: Client;
  blinders: BlindersServer;
  /** Every text the agent received, in order. */
  outputs: string[];
  call(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  close(): Promise<void>;
}

export async function connect(
  options: BlindersServerOptions,
  capabilities: ClientCapabilities = {},
  setup?: (client: Client) => void,
): Promise<Harness> {
  const blinders = createBlindersServer({ headless: true, ...options });
  const client = new Client({ name: "blinders-test", version: "0.0.0" }, { capabilities });
  setup?.(client);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await blinders.server.connect(serverTransport);
  await client.connect(clientTransport);
  const outputs: string[] = [];
  return {
    client,
    blinders,
    outputs,
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as Array<{ type: string; text?: string }>;
      const text = content.map((c) => c.text ?? "").join("\n");
      outputs.push(text);
      return { text, isError: Boolean(result.isError) };
    },
    async close() {
      await client.close().catch(() => {});
      await blinders.close();
    },
  };
}

export function leakedCanaries(texts: string[]): string[] {
  const all = texts.join("\n");
  return CANARIES.filter((c) => all.includes(c));
}

/** First ref whose label in the snapshot text matches, e.g. refFor(text, "button", "Buy now"). */
export function refFor(snapshot: string, role: string, name: string): string {
  const re = new RegExp(`\\[${role} (e\\d+) "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`);
  const m = re.exec(snapshot);
  if (!m) throw new Error(`no ${role} "${name}" in snapshot:\n${snapshot}`);
  return m[1]!;
}
