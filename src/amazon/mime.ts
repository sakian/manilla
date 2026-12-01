/**
 * The plain-text part of a raw email, as Gmail's `getRawContent()` gives it.
 *
 * Just enough MIME for the emails this reads: nested multiparts, and a text
 * part sent as quoted-printable, base64 or as is. Gmail's own `getPlainBody()`
 * would be simpler for the script, but it is a rendering of the HTML rather
 * than the text part Amazon wrote, and its layout is Google's to change.
 */

type Part = { headers: Map<string, string>; body: string };

function split(raw: string): Part {
  const text = raw.replace(/\r\n?/g, '\n');
  const end = text.indexOf('\n\n');
  const head = end === -1 ? text : text.slice(0, end);
  const body = end === -1 ? '' : text.slice(end + 2);
  const headers = new Map<string, string>();
  // A header continues on lines that start with whitespace.
  for (const line of head.replace(/\n[ \t]+/g, ' ').split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { headers, body };
}

function parameter(header: string, name: string): string | undefined {
  const match = header.match(new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i'));
  return match?.[1] ?? match?.[2];
}

function decode(part: Part): string {
  const encoding = (part.headers.get('content-transfer-encoding') ?? '7bit').toLowerCase();
  const charset = (parameter(part.headers.get('content-type') ?? '', 'charset') ?? 'utf-8').toLowerCase();
  const textOf = (bytes: Buffer) => (/^(iso-8859-1|latin1|windows-1252|us-ascii)$/.test(charset) ? bytes.toString('latin1') : bytes.toString('utf8'));

  if (encoding === 'base64') return textOf(Buffer.from(part.body.replace(/\s+/g, ''), 'base64'));
  if (encoding === 'quoted-printable') {
    const joined = part.body.replace(/=\n/g, '');
    const bytes: number[] = [];
    for (let at = 0; at < joined.length; at++) {
      const hex = joined[at] === '=' ? joined.slice(at + 1, at + 3) : '';
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        at += 2;
      } else {
        // Anything else stands for itself, as UTF-8 if it is outside ASCII.
        bytes.push(...Buffer.from(joined[at]!, 'utf8'));
      }
    }
    return textOf(Buffer.from(bytes));
  }
  return part.body;
}

function find(part: Part, depth: number): string | null {
  const type = part.headers.get('content-type') ?? 'text/plain';
  if (/^multipart\//i.test(type)) {
    const boundary = parameter(type, 'boundary');
    if (!boundary || depth > 5) return null;
    const pieces = part.body.split(`--${boundary}`);
    // The first piece is the preamble, and the one after the closing boundary starts with "--".
    for (const piece of pieces.slice(1)) {
      if (piece.startsWith('--')) break;
      const found = find(split(piece.replace(/^\n/, '')), depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  if (/^text\/plain/i.test(type)) return decode(part);
  return null;
}

/** The first plain-text part, decoded, or null if there is none. */
export function plainTextOf(raw: string): string | null {
  return find(split(raw), 0);
}
