import { parseArgs } from "node:util";
import type { BlindersServerOptions } from "./server.js";

export const USAGE = `Usage: blinders-mcp [options]

A stdio MCP server that gives the agent a masked browser: untrusted page regions (reviews,
comments, ads, emails) become placeholders the agent can only ask typed questions about.

Options:
  --headed               Show the browser window (default: headless)
  --cdp-endpoint URL     Attach to a running Chromium (e.g. http://localhost:9222)
  --model-path DIR       Folder holding onnx-community/kev-0.6b-ONNX
                         (default: nearest .models folder, else download from Hugging Face)
  --log FILE             Append the trusted log (questions, distributions, actions) as JSON lines
  --reader kev|mock      Reader behind blinders_ask (default: kev)
  --elicit               Ask the user through MCP elicitation when an answer is deferred.
                         The request shows the hidden text: use it only with a client that
                         shows elicitations to the user and never adds them to the model's context
  --allow-file           Let browser_navigate open file: URLs (default: http and https only)
  -h, --help             Show this help
  -v, --version          Show the version
`;

export type CliCommand = { kind: "help" } | { kind: "version" } | { kind: "run"; options: BlindersServerOptions };

export function parseCli(argv: string[]): CliCommand {
  const { values } = parseArgs({
    args: argv,
    options: {
      headed: { type: "boolean" },
      "cdp-endpoint": { type: "string" },
      "model-path": { type: "string" },
      log: { type: "string" },
      reader: { type: "string" },
      elicit: { type: "boolean" },
      "allow-file": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) return { kind: "help" };
  if (values.version) return { kind: "version" };
  const reader = values.reader ?? "kev";
  if (reader !== "kev" && reader !== "mock") throw new Error(`--reader must be kev or mock, got "${reader}"`);
  const options: BlindersServerOptions = {
    headless: !values.headed,
    readerKind: reader,
    elicit: Boolean(values.elicit),
  };
  if (values["cdp-endpoint"]) options.cdpEndpoint = values["cdp-endpoint"];
  if (values["model-path"]) options.modelPath = values["model-path"];
  if (values.log) options.logFile = values.log;
  if (values["allow-file"]) options.allowFile = true;
  return { kind: "run", options };
}
