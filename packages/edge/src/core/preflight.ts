const ENV_KEY = /^[A-Za-z_][\w]*$/u;
const LINE_BREAK = /\r?\n/u;

function unquoteDouble(value: string): string {
  return value.replace(/\\([nrt"\\])/gu, (_match, escaped: string) => {
    if (escaped === "n") return "\n";
    if (escaped === "r") return "\r";
    if (escaped === "t") return "\t";
    return escaped;
  });
}

/** Index of the quote that closes `value[0]`; inside double quotes a backslash escapes the next character. */
function findClosingQuote(value: string, quote: string): number {
  for (let index = 1; index < value.length; index += 1) {
    const character = value[index];
    if (quote === '"' && character === "\\") {
      index += 1;
    } else if (character === quote) {
      return index;
    }
  }
  return -1;
}

function parseValue(rawValue: string, lineNumber: number): string {
  const value = rawValue.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const closing = findClosingQuote(value, quote);
    if (closing === -1) {
      throw new SyntaxError(`Unterminated quoted value on line ${lineNumber}`);
    }
    const rest = value.slice(closing + 1).trim();
    if (rest !== "" && !rest.startsWith("#")) {
      throw new SyntaxError(`Unexpected text after the quoted value on line ${lineNumber}`);
    }
    const inner = value.slice(1, closing);
    return quote === '"' ? unquoteDouble(inner) : inner;
  }
  const comment = value.search(/\s#/u);
  return (comment === -1 ? value : value.slice(0, comment)).trim();
}

/**
 * Parses dotenv-style text such as Wrangler's `.dev.vars`: `KEY=value` lines, optional `export`, `#` comments, and
 * single- or double-quoted values (double quotes understand `\n`, `\r`, `\t`, `\"`, and `\\`). Values never span
 * lines. Errors name the line number only, never its contents, so a malformed secret is not echoed.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const output: Record<string, string> = {};
  const lines = text.split(LINE_BREAK);
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const assignment = line.startsWith("export ") ? line.slice("export ".length).trimStart() : line;
    const separator = assignment.indexOf("=");
    const key = separator === -1 ? "" : assignment.slice(0, separator).trim();
    if (!ENV_KEY.test(key)) {
      throw new SyntaxError(`Expected KEY=value on line ${index + 1}`);
    }
    output[key] = parseValue(assignment.slice(separator + 1), index + 1);
  }
  return output;
}
