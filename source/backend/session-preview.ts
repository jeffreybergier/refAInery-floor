// @relation(RF-SW-FLOOR-124, scope=range_start, role=Implementation)
/** A compact, plain-text excerpt, never HTML. Normalize before clipping. */
export function sessionExcerpt(text: string, limit: number) {
  const plain = text
    .replace(/^[ \t]*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/gm, "")
    .replace(/^[ \t]*```[^\r\n]*$/gm, "")
    .replace(/!?\[([^\]\n]*)\]\([^\s)]+\)/g, "$1")
    .replace(/(\*\*|__|~~|`)([^\n]+?)\1/g, "$2")
    .replace(/\s+/g, " ").trim();
  if (plain.length <= limit) return plain;
// @relation(RF-SW-FLOOR-124, scope=range_end, role=Implementation)
// @relation(RF-SW-FLOOR-131, scope=range_start, role=Implementation)
  const clipped = plain.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
  return `${clipped}…`;
}
// @relation(RF-SW-FLOOR-131, scope=range_end, role=Implementation)
