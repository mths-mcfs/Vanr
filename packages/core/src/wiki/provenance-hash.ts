// Browser-safe provenance hashing without Milkdown/top-level-await imports.
import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import type { WikiProvenanceBlockType } from "@vanr/contract";

export function normalizeProvenanceText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

export function provenanceBlockHash(text: string): string {
  const norm = normalizeProvenanceText(text);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < norm.length; i++) {
    const ch = norm.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function proseNodeBlockType(name: string): WikiProvenanceBlockType {
  switch (name) {
    case "heading":
      return "heading";
    case "code_block":
    case "fence":
      return "code";
    case "blockquote":
      return "blockquote";
    case "bullet_list":
    case "ordered_list":
      return "list";
    case "table":
      return "table";
    case "hr":
    case "horizontal_rule":
      return "thematic_break";
    case "toggle":
      return "toggle";
    default:
      return "paragraph";
  }
}

export function extractProseBlockText(node: ProseNode): string {
  return node.textBetween(0, node.content.size, " ", (leaf) => {
    if (leaf.type.name === "wiki_link") {
      const raw = String(leaf.attrs.raw ?? "");
      const inner = raw.replace(/^!?\[\[/, "").replace(/\]\]$/, "");
      const pipe = inner.indexOf("|");
      return pipe >= 0 ? inner.slice(pipe + 1) : inner;
    }
    if (leaf.type.name === "wiki_mention") {
      const kind = String(leaf.attrs.kind ?? "");
      const id = String(leaf.attrs.id ?? "");
      return kind && id ? `@(vanr:${kind}:${id})` : "";
    }
    if (leaf.type.name === "wiki_raw") {
      return String(leaf.attrs.raw ?? "");
    }
    if (leaf.type.name === "hardbreak") return " ";
    if (leaf.type.name === "image") return String(leaf.attrs.alt ?? "");
    return "";
  });
}
