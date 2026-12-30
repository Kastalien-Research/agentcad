// Split literal command arguments for path checks and native worker hooks.
// Keep quoted strings intact. Never execute a command to inspect it.
export function* words(text) {
  let word = "", quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && quote !== "'") {
      const next = text[++i];
      if (next && next !== "\n") word += next;
    } else if (quote === ch) quote = "";
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
    else if (!quote && ch === "#" && !word) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (!quote && /[\s;|&<>()]/.test(ch)) {
      if (word) yield { word };
      word = "";
      if (ch === "\n" || !/\s/.test(ch)) yield { op: ch };
    } else word += ch;
  }
  if (word) yield { word };
  yield { op: ";" };
}
