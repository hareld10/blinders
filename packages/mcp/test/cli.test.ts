import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CANARIES, startShop, type Shop } from "./fixtures/shop.js";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const tsx = join(pkg, "..", "..", "node_modules", ".bin", "tsx");

let shop: Shop;
beforeAll(async () => {
  shop = await startShop();
});
afterAll(async () => {
  await shop?.close();
});

describe("blinders-mcp over stdio", () => {
  it("serves the tools, masks a page, answers with --reader mock and writes the trusted log", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "blinders-mcp-")), "log.jsonl");
    const transport = new StdioClientTransport({
      command: tsx,
      args: ["--conditions=source", "src/cli.ts", "--reader", "mock", "--log", log],
      cwd: pkg,
      stderr: "pipe",
    });
    const client = new Client({ name: "cli-test", version: "0.0.0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain("blinders_ask");
      const nav = await client.callTool({ name: "browser_navigate", arguments: { url: shop.url + "/product/breeze" } });
      const text = (nav.content as Array<{ text: string }>)[0]!.text;
      expect(text).toMatch(/\[untrusted#1 review, \d+ chars\]/);
      const ask = await client.callTool({
        name: "blinders_ask",
        arguments: { target: "untrusted#2", type: "enum", question: "Delivery?", options: ["on time", "late", "not mentioned"] },
      });
      const answer = JSON.parse((ask.content as Array<{ text: string }>)[0]!.text);
      expect(["ok", "deferred"]).toContain(answer.status);
      const all = text + JSON.stringify(ask);
      expect(CANARIES.filter((c) => all.includes(c))).toEqual([]);
    } finally {
      await client.close();
    }
    expect(existsSync(log)).toBe(true);
    const events = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["server_started", "navigate", "snapshot", "ask"]));
    const ask = events.find((e) => e.type === "ask");
    expect(ask.distribution).toHaveLength(3);
    expect(ask.reader).toMatch(/mock/);
  });
});
