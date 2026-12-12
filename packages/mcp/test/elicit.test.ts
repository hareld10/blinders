import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ElicitRequestSchema, type ElicitRequest } from "@modelcontextprotocol/sdk/types.js";
import { createMockReader } from "blinders";
import { connect, leakedCanaries } from "./helpers.js";
import { startShop, type Shop } from "./fixtures/shop.js";

/** Never confident: every answer is deferred. */
const unsure = createMockReader((_state, q) => q.options.map(() => 1 / q.options.length));

let shop: Shop;
beforeAll(async () => {
  shop = await startShop();
});
afterAll(async () => {
  await shop?.close();
});

const question = { target: "untrusted#2", type: "bool", question: "Does this review say delivery was on time?" };

describe("deferred answers", () => {
  it("are returned as deferred when elicitation is off", async () => {
    const h = await connect({ reader: unsure });
    try {
      await h.call("browser_navigate", { url: shop.url + "/product/breeze" });
      const answer = JSON.parse((await h.call("blinders_ask", question)).text);
      expect(answer.status).toBe("deferred");
      expect(answer.value).toBeUndefined();
      expect(h.blinders.log.recent.find((e) => e.type === "escalation")).toMatchObject({ outcome: "deferred" });
    } finally {
      await h.close();
    }
  });

  it("are returned as deferred when --elicit is set but the client cannot elicit", async () => {
    const h = await connect({ reader: unsure, elicit: true });
    try {
      await h.call("browser_navigate", { url: shop.url + "/product/breeze" });
      const answer = JSON.parse((await h.call("blinders_ask", question)).text);
      expect(answer.status).toBe("deferred");
    } finally {
      await h.close();
    }
  });

  it("go to the user through elicitation with --elicit; the hidden text is shown to the user, not the agent", async () => {
    const requests: ElicitRequest["params"][] = [];
    const h = await connect({ reader: unsure, elicit: true }, { elicitation: { form: {} } }, (client) => {
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        requests.push(request.params);
        return { action: "accept", content: { answer: false } };
      });
    });
    try {
      await h.call("browser_navigate", { url: shop.url + "/product/breeze" });
      const answer = JSON.parse((await h.call("blinders_ask", question)).text);
      expect(answer).toMatchObject({ status: "ok", value: false, fromUser: true });
      expect(requests).toHaveLength(1);
      expect(requests[0]!.message).toContain("CANARY-BREEZE-9Q7");
      expect(JSON.stringify((requests[0] as { requestedSchema?: unknown }).requestedSchema)).toContain('"boolean"');
      expect(leakedCanaries(h.outputs)).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("stay deferred when the user declines or answers with the wrong type", async () => {
    let reply: { action: "accept" | "decline"; content?: Record<string, string | number | boolean> } = { action: "decline" };
    const h = await connect({ reader: unsure, elicit: true }, { elicitation: { form: {} } }, (client) => {
      client.setRequestHandler(ElicitRequestSchema, async () => reply);
    });
    try {
      await h.call("browser_navigate", { url: shop.url + "/product/breeze" });
      expect(JSON.parse((await h.call("blinders_ask", question)).text).status).toBe("deferred");
      reply = { action: "accept", content: { answer: "yes please" } };
      expect(JSON.parse((await h.call("blinders_ask", question)).text).status).toBe("deferred");
    } finally {
      await h.close();
    }
  });
});
