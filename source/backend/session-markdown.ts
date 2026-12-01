import MarkdownIt from "markdown-it";
import { boxTable } from "./session-box-table.ts";

// Session text is untrusted, including text from locally installed extensions.
// No raw HTML, embedded remote resources, or relative links into the app.
// @relation(RF-SW-FLOOR-043, scope=line, role=Implementation)
const markdown = new MarkdownIt({ html: false, linkify: false });
markdown.block.ruler.before("paragraph", "session_box_table", boxTable, { alt: ["paragraph", "reference"] });
const { escapeHtml } = markdown.utils;
// @relation(RF-SW-FLOOR-043, scope=range_start, role=Implementation)
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  const token = tokens[index];
  if (!/^https?:\/\//i.test(String(token.attrGet("href") ?? ""))) {
    const index = token.attrIndex("href");
    if (index >= 0) token.attrs?.splice(index, 1);
  } else {
    token.attrSet("target", "_blank");
    token.attrSet("rel", "noopener noreferrer");
  }
  return renderer.renderToken(tokens, index, options);
};
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const label = renderer.renderInlineAsText(tokens[index].children ?? [], options, env);
  return `<span class="transcript-image-note">[Image${label ? `: ${escapeHtml(label)}` : ""}]</span>`;
};
// @relation(RF-SW-FLOOR-043, scope=range_end)
// Markdown-it emits inline style for table alignment; use a fixed class instead (CSP).
for (const rule of ["th_open", "td_open"]) {
  markdown.renderer.rules[rule] = (tokens, index, options, _env, renderer) => {
    const token = tokens[index], i = token.attrIndex("style");
    if (i >= 0 && token.attrs) {
      const align = /^text-align:(left|center|right)$/.exec(String(token.attrs[i][1]))?.[1];
      token.attrs.splice(i, 1);
      if (align) token.attrSet("class", `transcript-align-${align}`);
    }
    return renderer.renderToken(tokens, index, options);
  };
}
// The page title and card headings already occupy h1/h2.
for (const rule of ["heading_open", "heading_close"]) {
  markdown.renderer.rules[rule] = (tokens, index, options, _env, renderer) => {
    const token = tokens[index];
    token.tag = `h${Math.min(6, Number(token.tag.slice(1)) + 2)}`;
    return renderer.renderToken(tokens, index, options);
  };
}

export const renderSessionMarkdown = (text: string) => markdown.render(text);
