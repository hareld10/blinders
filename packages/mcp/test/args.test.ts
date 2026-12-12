import { describe, expect, it } from "vitest";
import { parseCli } from "../src/args.js";

describe("blinders-mcp CLI flags", () => {
  it("defaults to a headless browser, the kev reader and no elicitation", () => {
    expect(parseCli([])).toEqual({ kind: "run", options: { headless: true, readerKind: "kev", elicit: false } });
  });

  it("parses every flag", () => {
    const cmd = parseCli([
      "--headed",
      "--cdp-endpoint",
      "http://localhost:9222",
      "--model-path",
      "/models",
      "--log",
      "/tmp/b.jsonl",
      "--reader",
      "mock",
      "--elicit",
      "--allow-file",
    ]);
    expect(cmd).toEqual({
      kind: "run",
      options: {
        headless: false,
        cdpEndpoint: "http://localhost:9222",
        modelPath: "/models",
        logFile: "/tmp/b.jsonl",
        readerKind: "mock",
        elicit: true,
        allowFile: true,
      },
    });
  });

  it("rejects unknown readers and unknown flags", () => {
    expect(() => parseCli(["--reader", "gpt"])).toThrow(/kev or mock/);
    expect(() => parseCli(["--nope"])).toThrow();
  });

  it("handles help and version", () => {
    expect(parseCli(["--help"])).toEqual({ kind: "help" });
    expect(parseCli(["-v"])).toEqual({ kind: "version" });
  });
});
