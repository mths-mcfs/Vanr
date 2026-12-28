import { diffArrays } from "diff";

const MD_LINK = /\[([^\]\n]{0,300})\]\((\S{1,2000}?)(?:\s+"[^"]*")?\)/g;
const HTML_LINK = /<a\s[^>]*?href\s*=\s*["']([^"']{1,2000})["'][^>]*>([\s\S]{0,300}?)<\/a>/gi;
const BARE = /\bhttps?:\/\/[^\s<>()"'\]]{1,2000}/gi;

function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/** Marks misleading links as "text → destination" without following them over network. */
export function linksIn(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (label: string, href: string) => {
    const host = hostOf(href);
    const shown = label.trim();
    const shownHost = hostOf(shown.startsWith("http") ? shown : `https://${shown}`);
    const misleading =
      host !== null && shown !== href && shownHost !== null && /\./.test(shown) && shownHost !== host;
    const line = misleading ? `${shown} → ${href}` : href;
    if (!seen.has(line)) {
      seen.add(line);
      out.push(line);
    }
  };
  const covered: [number, number][] = [];
  for (const m of text.matchAll(MD_LINK)) {
    add(m[1] ?? "", m[2] ?? "");
    covered.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  }
  for (const m of text.matchAll(HTML_LINK)) {
    add((m[2] ?? "").replace(/<[^>]*>/g, ""), m[1] ?? "");
    covered.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  }
  for (const m of text.matchAll(BARE)) {
    const at = m.index ?? 0;
    if (covered.some(([a, b]) => at >= a && at < b)) continue;
    add(m[0], m[0].replace(/[.,;:!?]+$/, ""));
  }
  return out;
}

const DIFF_MAX_PAIRS = 4_000_000;

const MARK = { added: "+ ", removed: "- ", same: "  " } as const;

export function lineDiff(before: string, after: string): string {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  const changes =
    oldLines.length * newLines.length > DIFF_MAX_PAIRS
      ? [
          { removed: true, added: false, value: oldLines },
          { removed: false, added: true, value: newLines },
        ]
      : diffArrays(oldLines, newLines);
  return changes
    .flatMap((change) => {
      const mark = change.added ? MARK.added : change.removed ? MARK.removed : MARK.same;
      return change.value.map((line) => mark + line);
    })
    .join("\n");
}
