export interface ParsedMediaType {
  type: string;
  subtype: string;
  quality: number;
}

function specificity(pref: ParsedMediaType): number {
  return (pref.type === "*" ? 0 : 1) + (pref.subtype === "*" ? 0 : 1);
}

export function parseAcceptHeader(header: string): ParsedMediaType[] {
  if (!header) return [];
  return header
    .split(",")
    .map((range) => {
      const [mediaType, ...params] = range.trim().split(";");
      const [type = "*", subtype = "*"] = (mediaType ?? "").trim().split("/");
      let quality = 1.0;
      for (const param of params) {
        const [key, value] = param.trim().split("=");
        if (key?.trim() === "q") {
          quality = Math.min(1.0, Math.max(0, parseFloat(value ?? "0") || 0));
        }
      }
      return {
        type: (type ?? "*").toLowerCase(),
        subtype: (subtype ?? "*").toLowerCase(),
        quality,
      };
    })
    .sort((a, b) => {
      if (b.quality !== a.quality) return b.quality - a.quality;
      return specificity(b) - specificity(a);
    });
}

function matchesRange(pref: ParsedMediaType, type: string, subtype: string): boolean {
  return (
    (pref.type === "*" || pref.type === type) && (pref.subtype === "*" || pref.subtype === subtype)
  );
}

export function mediaTypeMatches(pref: ParsedMediaType, type: string, subtype: string): boolean {
  return pref.quality !== 0 && matchesRange(pref, type, subtype);
}

const FORMAT_REGISTRY = new Map<string, ReadonlyArray<readonly [string, string]>>([
  [
    "html",
    [
      ["text", "html"],
      ["application", "xhtml+xml"],
    ],
  ],
  ["markdown", [["text", "markdown"]]],
]);

export function registerFormat(
  key: string,
  mediaTypes: ReadonlyArray<readonly [string, string]>,
): void {
  FORMAT_REGISTRY.set(key, mediaTypes);
}

export function getRegisteredFormats(): ReadonlyArray<string> {
  return Array.from(FORMAT_REGISTRY.keys());
}

const DEFAULT_AVAILABLE = ["html", "markdown"] as const;

export function negotiateFormat<T extends string = "html" | "markdown">(
  accept: string,
  available?: ReadonlyArray<T>,
): T | null {
  const formats = available ?? (DEFAULT_AVAILABLE as ReadonlyArray<unknown> as ReadonlyArray<T>);
  if (formats.length === 0) return null;

  const prefs = parseAcceptHeader(accept);
  if (prefs.length === 0) return formats[0] ?? null;

  let best: T | null = null;
  let bestQuality = 0;
  for (const fmt of formats) {
    const mediaTypes = FORMAT_REGISTRY.get(fmt);
    if (!mediaTypes) continue;

    // Preferences are quality-sorted. Only a more specific range can
    // override the first match, even when it excludes the format (q=0).
    let rank = -1;
    let quality = 0;
    for (const pref of prefs) {
      const current = specificity(pref);
      if (current <= rank) continue;
      if (!mediaTypes.some(([type, subtype]) => matchesRange(pref, type, subtype))) continue;
      rank = current;
      quality = pref.quality;
      if (rank === 2) break;
    }

    if (quality > bestQuality) {
      best = fmt;
      bestQuality = quality;
    }
  }
  return best;
}

/**
 * Decide whether a request should be served the markdown twin instead of HTML.
 *
 * This encodes the AEO spec §5 rule for UA-based markdown: a known AI bot MAY
 * receive markdown, but "UA detection MUST NOT override an explicit `Accept`".
 * Markdown is served when either:
 *
 *   1. RFC 7231 negotiation on the `Accept` header already picks markdown, or
 *   2. the request is from a known AI bot AND markdown is at least as
 *      acceptable as HTML for that `Accept` header.
 *
 * Case 2 is checked by negotiating with markdown listed first, so a tie (a
 * wildcard Accept, or no Accept at all) resolves to markdown for bots, while an
 * explicit `Accept: text/html` (where HTML strictly outranks markdown, or
 * markdown is not acceptable at all) keeps the bot on HTML.
 */
export function shouldServeMarkdown(accept: string, isBot: boolean): boolean {
  if (negotiateFormat(accept) === "markdown") return true;
  if (!isBot) return false;
  return negotiateFormat(accept, ["markdown", "html"]) === "markdown";
}
