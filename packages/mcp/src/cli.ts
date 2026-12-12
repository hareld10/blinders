/**
 * blinders-mcp: stdio MCP server. stdout carries the protocol; diagnostics go to stderr.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseCli, USAGE } from "./args.js";
import { createBlindersServer, SERVER_VERSION } from "./server.js";

async function main(): Promise<void> {
  let command;
  try {
    command = parseCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`blinders-mcp: ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    process.exit(2);
  }
  if (command.kind === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (command.kind === "version") {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }

  const blinders = createBlindersServer(command.options);
  const transport = new StdioServerTransport();
  let closing = false;
  const shutdown = async (code: number) => {
    if (closing) return;
    closing = true;
    await blinders.close().catch(() => {});
    process.exit(code);
  };
  transport.onclose = () => void shutdown(0);
  process.stdin.on("end", () => void shutdown(0));
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));

  await blinders.server.connect(transport);
  const info = blinders.readerInfo;
  const where = "modelPath" in info && info.modelPath ? info.modelPath : info.kind === "kev" ? "Hugging Face" : "-";
  process.stderr.write(
    `blinders-mcp ${SERVER_VERSION} ready (reader: ${info.kind}${info.kind === "kev" ? ` from ${where}` : ""}` +
      `${command.options.logFile ? `, log: ${command.options.logFile}` : ""})\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`blinders-mcp: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
