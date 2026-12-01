// Accept a space-separated marker (or a marker by itself), but not a
// hyphenated word, negative number or Markdown emphasis.
const BULLET_MARKER = /^( *)(?:[-•*])(?: |(?=\r?$))/;

function isEmptyBullet(line: string): boolean {
  const marker = BULLET_MARKER.exec(line);
  return marker !== null && !line.slice(marker[0].length).trim();
}

export function continueBulletOnEnter(value: string, selStart: number, selEnd: number): { value: string; cursor: number } | null {
  const lineStart = selStart === 0 ? 0 : value.lastIndexOf("\n", selStart - 1) + 1;
  const nextNewline = value.indexOf("\n", selStart);
  const lineEnd = nextNewline === -1 ? value.length : nextNewline;
  const line = value.slice(lineStart, lineEnd);
  const marker = BULLET_MARKER.exec(line);
  if (!marker) return null;

  if (isEmptyBullet(line)) {
    // Keep the line break (if any), but remove even the indentation so the
    // caret is ready for ordinary text at the beginning of this line.
    const end = line.endsWith("\r") ? lineEnd - 1 : lineEnd;
    return { value: value.slice(0, lineStart) + value.slice(end), cursor: lineStart };
  }

  const inserted = "\n" + marker[1] + "- ";
  return { value: value.slice(0, selStart) + inserted + value.slice(selEnd), cursor: selStart + inserted.length };
}

export function bulletTextIsEmpty(value: string): boolean {
  return value.split("\n").every((line) => !line.trim() || isEmptyBullet(line));
}

/** Drop only the final line if it is an unfilled bullet, including its
 * preceding newline. Do not trim any other learner-entered text. */
export function stripTrailingEmptyBullet(value: string): string {
  const newline = value.lastIndexOf("\n");
  if (!isEmptyBullet(value.slice(newline + 1))) return value;
  if (newline === -1) return "";
  return value.slice(0, value[newline - 1] === "\r" ? newline - 1 : newline);
}
