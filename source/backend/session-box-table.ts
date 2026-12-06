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

/** Pi terminal output may be pasted back into prompts as a Unicode table. */
export function boxTable(state: StateBlock, start: number, end: number, silent: boolean) {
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
  const rows: string[][] = [];
  let cells: string[][] | undefined;
  let line = start + 1;
  for (; line < end; line++) {
    if (indent(line) < 0 || indent(line) >= 4) return false;
    const text = read(line).trimEnd();
    if (text === divider || text === bottom) {
      if (!cells) return false;
      rows.push(cells.map(parts => parts.join("\n").trim()));
      cells = undefined;
      if (text === bottom) break;
    } else {
      if (!text.startsWith(frame.bar) || !text.endsWith(frame.bar)) return false;
      const parts = text.slice(1, -1).split(frame.bar);
      if (parts.length !== columns.length) return false;
      if (!cells) cells = parts.map(part => [part.trim()]);
      else for (let i = 0; i < parts.length; i++) cells[i].push(parts[i].trim());
    }
  }
  // Require a matching lower border and a header separated from at least one body row.
  if (line === end || rows.length < 2) return false;
  if (silent) return true;
// @relation(RF-SW-FLOOR-096, scope=range_end)

// @relation(RF-SW-FLOOR-097, scope=range_start, role=Implementation)
  const table = state.push("table_open", "table", 1);
  table.map = [start, line + 1];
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
  state.line = line + 1;
  return true;
}
// @relation(RF-SW-FLOOR-097, scope=range_end)
