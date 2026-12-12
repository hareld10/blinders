/**
 * Line-oriented text builder with HTML-like whitespace rules: runs of whitespace collapse to one
 * space, blocks start new lines, empty lines are dropped. Used for view.text (with "#"/"- "
 * prefixes and control tokens), for HiddenRegion.text (plain) and, in one-line mode, for names.
 */
export class Writer {
  private readonly lines: string[] = [];
  private cur = "";
  /** Pending prefix for the next line that receives content ("## ", "- "). */
  private prefix = "";
  /** A collapsible space is pending before the next content. */
  private space = false;
  /** Pending table cell separator. */
  private sep: string | null = null;
  private readonly rows: number[] = [];
  /** Inside <pre>: keep line breaks and spaces. */
  pre = 0;
  /** Number of content writes so far (used to tell whether a table row has content yet). */
  writes = 0;

  constructor(private readonly oneLine = false) {}

  /** End the current line if it has content. A pending prefix survives an empty line. */
  block(): void {
    if (this.oneLine) {
      if (this.cur.length) this.space = true;
      return;
    }
    if (this.cur.length) {
      this.lines.push(this.cur.trimEnd());
      this.cur = "";
      this.prefix = "";
    }
    this.space = false;
    this.sep = null;
  }

  /** <br>: always a line break, even inside a line. */
  lineBreak(): void {
    this.block();
  }

  setPrefix(prefix: string): void {
    if (this.oneLine) return;
    this.block();
    this.prefix = prefix;
  }

  rowStart(): void {
    this.block();
    this.rows.push(this.writes);
  }

  cell(): void {
    const start = this.rows[this.rows.length - 1];
    if (start !== undefined && this.writes > start) this.sep = " | ";
  }

  rowEnd(): void {
    this.rows.pop();
    this.block();
  }

  /** Raw text from a text node. */
  text(raw: string): void {
    if (this.pre > 0 && !this.oneLine) {
      const parts = raw.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").split("\n");
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) this.block();
        const p = (parts[i] ?? "").replace(/[\u0000-\u0008\u000b-\u001f]/g, "");
        if (p.trim().length) this.putRaw(p);
      }
      return;
    }
    const t = raw.replace(/\s+/g, " ");
    if (t === "" || t === " ") {
      if (t === " " && this.cur.length) this.space = true;
      return;
    }
    const lead = t.charCodeAt(0) === 32;
    const trail = t.charCodeAt(t.length - 1) === 32;
    this.put(t.trim(), lead);
    if (trail) this.space = true;
  }

  /** A token that is always separated from its neighbours by a space ("[link e3 ...]"). */
  atom(s: string): void {
    this.put(s, true);
    this.space = true;
  }

  private put(s: string, spaceBefore: boolean): void {
    if (!this.cur.length) {
      this.cur = this.prefix + s;
      this.prefix = "";
      this.sep = null;
    } else if (this.sep !== null) {
      this.cur = this.cur.trimEnd() + this.sep + s;
      this.sep = null;
    } else {
      if ((spaceBefore || this.space) && !this.cur.endsWith(" ")) this.cur += " ";
      this.cur += s;
    }
    this.space = false;
    this.writes++;
  }

  private putRaw(s: string): void {
    if (!this.cur.length) {
      this.cur = this.prefix + s;
      this.prefix = "";
    } else {
      if (this.sep !== null) {
        this.cur += this.sep;
        this.sep = null;
      } else if (this.space && !this.cur.endsWith(" ")) this.cur += " ";
      this.cur += s;
    }
    this.space = false;
    this.writes++;
  }

  finish(): string {
    if (this.oneLine) return this.cur.replace(/\s+/g, " ").trim();
    this.block();
    return this.lines.join("\n");
  }
}
