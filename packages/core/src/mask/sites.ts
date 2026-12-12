/**
 * Site-specific rules, keyed by hostname. Popular sites use class names the generic token rules
 * cannot see ("commtext", "comtr" on Hacker News). Each rule is reported as `site:<hostname>`.
 *
 * App rules match the markup of widely deployed software on any host (Mastodon and Discourse are
 * self-hosted; X and Gmail markup also shows up in saved and embedded pages). Each is reported as
 * `app:<name>`.
 *
 * Both run with the structural rules (rule 4): after labels, microdata and ARIA, before the generic
 * class/id tokens, and not inside [data-trusted] / trustedSelectors or in "labeled" mode.
 * Keep entries small and item-level: one selector per unit of user-written content.
 */
import type { RegionKind } from "../types.js";
import type { RuleMatch } from "./rules.js";
import { safeMatches } from "./dom.js";

export interface SiteRule {
  selector: string;
  kind: RegionKind;
}

export const SITE_RULES: Record<string, SiteRule[]> = {
  "news.ycombinator.com": [
    // One row per comment: author, age, text and reply link.
    { selector: "tr.athing.comtr", kind: "comment" },
    { selector: ".commtext", kind: "comment" },
    // Text of Ask HN / Show HN submissions.
    { selector: ".toptext", kind: "post" },
  ],
  "lobste.rs": [
    // Text of a submitted story (comments are found by the generic "comment" class rule).
    { selector: ".story_text", kind: "post" },
  ],
  "mail.google.com": [
    // Everything the sender of an email writes and Gmail shows outside the open body (.a3s, an app rule):
    // inbox row sender name, subject and snippet; thread subject, sender name and address. Short class
    // names, so only on Gmail's host; the most distinctive forms are app rules too (APP_RULES).
    { selector: "tr.zA, .zF, .yP, .bog, .bqe, .y2", kind: "email" },
    // Thread view: subject, sender name and address, other recipients' display names, attachment names.
    { selector: "h2.hP, .gD, .go, .g2, .aV3", kind: "email" },
  ],
};

/**
 * Hosts whose document title is written by third parties (Gmail: "SUBJECT - me@gmail.com - Gmail").
 * MaskOptions.untrustedTitle defaults to true there.
 */
const UNTRUSTED_TITLE_HOSTS = ["mail.google.com"];

/** True when the document title of this URL is attacker-written by default (see UNTRUSTED_TITLE_HOSTS). */
export function titleUntrustedFor(url: string): boolean {
  const host = hostOf(url);
  return host !== "" && UNTRUSTED_TITLE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export interface AppRule extends SiteRule {
  name: string;
}

/** Distinctive class names / test ids of user-content bodies in widely deployed apps. */
export const APP_RULES: AppRule[] = [
  { name: "mastodon", selector: ".status__content", kind: "post" },
  { name: "x", selector: '[data-testid="tweetText"]', kind: "post" },
  { name: "discourse", selector: ".cooked", kind: "post" },
  { name: "gmail", selector: ".a3s, tr.zA, h2.hP, span.gD[email], span.g2[email], span.zF[email], span.yP[email]", kind: "email" },
];
const APP_COMBINED = APP_RULES.map((r) => r.selector).join(", ");

export function matchApp(el: Element): RuleMatch | null {
  if (!safeMatches(el, APP_COMBINED)) return null;
  for (const r of APP_RULES) {
    if (safeMatches(el, r.selector)) return { kind: r.kind, source: "rule", rule: `app:${r.name}`, level: "item" };
  }
  return null;
}

export interface SiteMatcher {
  host: string;
  rules: SiteRule[];
  combined: string;
}

/** Rules for the document's host (exact host or any subdomain of a listed host). */
export function siteMatcherFor(url: string): SiteMatcher | null {
  const host = hostOf(url);
  if (!host) return null;
  for (const key of Object.keys(SITE_RULES)) {
    if (host === key || host.endsWith(`.${key}`)) {
      const rules = SITE_RULES[key] ?? [];
      if (rules.length === 0) return null;
      return { host: key, rules, combined: rules.map((r) => r.selector).join(", ") };
    }
  }
  return null;
}

export function matchSite(el: Element, site: SiteMatcher): RuleMatch | null {
  if (!safeMatches(el, site.combined)) return null;
  for (const r of site.rules) {
    if (safeMatches(el, r.selector)) return { kind: r.kind, source: "rule", rule: `site:${site.host}`, level: "item" };
  }
  return null;
}
