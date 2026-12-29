/**
 * Incremental JSON string-field extractor for Open Responses `function_call_arguments.delta`.
 */
export class JsonStringField {
  private buf = '';
  private state: 'seeking' | 'reading' | 'done' = 'seeking';
  private escaped = false;
  private unicodeBuf: string | null = null;
  private scanPos = 0;

  constructor(private readonly fieldName: string) {}

  feed(delta: string): string {
    if (this.state === 'done' || !delta) return '';
    this.buf += delta;
    let out = '';

    if (this.state === 'seeking') {
      const needle = `"${this.fieldName}"`;
      const idx = this.buf.indexOf(needle, Math.max(0, this.scanPos - needle.length));
      if (idx < 0) {
        this.scanPos = this.buf.length;
        return '';
      }
      const colon = this.buf.indexOf(':', idx + needle.length);
      if (colon < 0) return '';
      let pos = colon + 1;
      while (pos < this.buf.length && /\s/.test(this.buf[pos]!)) pos++;
      if (pos >= this.buf.length) return '';
      if (this.buf[pos] !== '"') {
        this.state = 'done';
        return '';
      }
      this.state = 'reading';
      this.scanPos = pos + 1;
    }

    while (this.scanPos < this.buf.length && this.state === 'reading') {
      const ch = this.buf[this.scanPos++]!;
      if (this.unicodeBuf !== null) {
        this.unicodeBuf += ch;
        if (this.unicodeBuf.length === 4) {
          const code = Number.parseInt(this.unicodeBuf, 16);
          if (Number.isFinite(code)) out += String.fromCharCode(code);
          this.unicodeBuf = null;
        }
        continue;
      }
      if (this.escaped) {
        this.escaped = false;
        switch (ch) {
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case 'u': this.unicodeBuf = ''; break;
          default: out += ch; break;
        }
        continue;
      }
      if (ch === '\\') {
        this.escaped = true;
        continue;
      }
      if (ch === '"') {
        this.state = 'done';
        break;
      }
      out += ch;
    }
    return out;
  }
}
