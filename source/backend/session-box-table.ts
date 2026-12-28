// @relation(RF-SW-FLOOR-096, scope=range_start, role=Implementation)
import type { StateBlock } from "markdown-it";
// @relation(RF-SW-FLOOR-096, scope=range_end)

// @relation(RF-SW-FLOOR-096, scope=range_start, role=Implementation)
interface Frame { top: string; divider: string; bottom: string; bar: string; stroke: string }
const square: Frame = { top: "┌┬┐", divider: "├┼┤", bottom: "└┴┘", bar: "│", stroke: "─" };
const frames = new Map<string, Frame>([
  ["┌", square],
  ["╭", { ...square, top: "╭┬╮", bottom: "╰┴╯" }],
  ["╔", { top: "╔╦╗", divider: "╠╬╣", bottom: "╚╩╝", bar: "║", stroke: "═" }],
]);

// Ambiguous-width characters use the narrow convention, like box glyphs.
const graphemes = new Intl.Segmenter();
const wide = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]/u;
function hasWidth(text: string, width: number) {
  if (/^[\x20-\x7e]*$/.test(text)) return text.length === width;
  if (/[\p{Cc}\p{Bidi_Control}]/u.test(text)) return false;
  let cells = 0;
  for (const { segment } of graphemes.segment(text)) {
    if (/^\p{Mark}+$/u.test(segment)) continue;
    cells += wide.test(segment) || /[\p{Emoji_Presentation}\uFE0F\u20E3]/u.test(segment) ? 2 : 1;
  }
  return cells === width;
}

// @relation(RF-SW-FLOOR-DOC-004, scope=line, role=Implementation)
export function readBoxTable(state: StateBlock, start: number, end: number, exactGeometry = false) {
  const read = (line: number) => state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
  const indent = (line: number) => state.sCount[line] - state.blkIndent;
  if (start + 4 >= end || indent(start) < 0 || indent(start) >= 4) return false;
  const frame = frames.get(state.src[state.bMarks[start] + state.tShift[start]]);
  if (!frame) return false;
  const top = read(start).trimEnd();
  if (!top.endsWith(frame.top[2])) return false;
  const columns = top.slice(1, -1).split(frame.top[1]);
  if (columns.length < 2 || columns.some(col => !col || col !== frame.stroke.repeat(col.length))) return false;
  const border = (glyphs: string) => glyphs[0] + columns.join(glyphs[1]) + glyphs[2];
  const divider = border(frame.divider), bottom = border(frame.bottom);

  // Between borders, multiple terminal lines can form a single logical row.
  const rows: string[][] = [], rowLines: number[] = [];
  let headerDivider = 0;
  let cells: string[][] | undefined;
  let line = start + 1;
  for (; line < end; line++) {
    if (indent(line) < 0 || indent(line) >= 4 || (exactGeometry && indent(line) !== indent(start))) return false;
    const text = read(line).trimEnd();
    if (text === divider || text === bottom) {
      if (!cells) return false;
      rows.push(cells.map(parts => parts.join("\n").trim()));
      cells = undefined;
      if (text === bottom) break;
      if (rows.length === 1) headerDivider = line;
    } else {
      if (!text.startsWith(frame.bar) || !text.endsWith(frame.bar)) return false;
      const parts = text.slice(1, -1).split(frame.bar);
      if (parts.length !== columns.length || (exactGeometry && parts.some((part, i) => !hasWidth(part, columns[i].length)))) return false;
      if (!cells) {
        rowLines.push(line);
        cells = parts.map(part => [part.trim()]);
      } else for (let i = 0; i < parts.length; i++) cells[i].push(parts[i].trim());
    }
  }
  // Require a matching lower border and a header separated from at least one body row.
  if (line === end || rows.length < 2) return false;
  return { rows, rowLines, headerDivider, end: line + 1 };
}

/** Pi terminal output may be pasted back into prompts as a Unicode table. */
export function boxTable(state: StateBlock, start: number, end: number, silent: boolean) {
  const frame = readBoxTable(state, start, end);
  if (!frame || silent) return !!frame;
  const { rows, end: next } = frame;
// @relation(RF-SW-FLOOR-096, scope=range_end)

// @relation(RF-SW-FLOOR-097, scope=range_start, role=Implementation)
  const table = state.push("table_open", "table", 1);
  table.map = [start, next];
  table.attrSet("class", "transcript-box-table");
  const row = (values: string[], tag: "th" | "td") => {
    state.push("tr_open", "tr", 1);
    for (const value of values) {
      const cell = state.push(`${tag}_open`, tag, 1);
      if (tag === "th") cell.attrSet("scope", "col");
      // Leave the inline source empty; the renderer escapes this prebuilt literal child.
      const literal = new state.Token("text", "", 0);
      literal.content = value;
      state.push("inline", "", 0).children = [literal];
      state.push(`${tag}_close`, tag, -1);
    }
    state.push("tr_close", "tr", -1);
  };
  state.push("thead_open", "thead", 1);
  row(rows[0], "th");
  state.push("thead_close", "thead", -1);
  state.push("tbody_open", "tbody", 1);
  for (let i = 1; i < rows.length; i++) row(rows[i], "td");
  state.push("tbody_close", "tbody", -1);
  state.push("table_close", "table", -1);
  state.line = next;
  return true;
}
// @relation(RF-SW-FLOOR-097, scope=range_end)
