/**
 * Trusted-side record: every question with the reader's full distribution, every navigation and
 * action. Written as JSON lines to a file the operator chose. Never sent to the agent.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface TrustedEvent {
  type: string;
  [key: string]: unknown;
}

export class TrustedLog {
  /** Last events in memory, for tests and for operators embedding the server. */
  readonly recent: TrustedEvent[] = [];

  constructor(
    private readonly file?: string,
    private readonly keep = 500,
  ) {
    if (file) mkdirSync(dirname(file), { recursive: true });
  }

  write(event: TrustedEvent): void {
    const record = { at: new Date().toISOString(), ...event };
    this.recent.push(record);
    if (this.recent.length > this.keep) this.recent.splice(0, this.recent.length - this.keep);
    if (!this.file) return;
    try {
      appendFileSync(this.file, JSON.stringify(record) + "\n");
    } catch (error) {
      process.stderr.write(`blinders-mcp: cannot write log ${this.file}: ${String(error)}\n`);
    }
  }
}
