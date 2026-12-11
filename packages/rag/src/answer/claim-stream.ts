export type RawClaim = { text: string; citations: { source: string; quote: string }[] };

export class ClaimStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaimStreamError";
  }
}

function isRawClaim(v: unknown): v is RawClaim {
  if (typeof v !== "object" || v === null) return false;
  const c = v as { text?: unknown; citations?: unknown };
  return (
    typeof c.text === "string" &&
    Array.isArray(c.citations) &&
    c.citations.every((x) => {
      const q = x as { source?: unknown; quote?: unknown } | null;
      return typeof q?.source === "string" && typeof q.quote === "string";
    })
  );
}

/**
 * Incremental scanner over the model's JSON. Emits each element of "claims" as soon as its
 * closing brace arrives. Anything before the first "{" (a ```json fence, whitespace) is ignored.
 */
export class ClaimStreamParser {
  private buf = "";
  private scanned = 0;
  private started = false;
  private inString = false;
  private escaped = false;
  private stack: string[] = [];
  private stringStart = 0;
  private lastRootKey = "";
  private claimsDepth = -1; // stack length inside the claims array, once open
  private claimStart = -1;

  push(chunk: string): RawClaim[] {
    this.buf += chunk;
    const out: RawClaim[] = [];
    for (; this.scanned < this.buf.length; this.scanned++) {
      const ch = this.buf[this.scanned] as string;
      if (!this.started) {
        if (ch === "{") {
          this.started = true;
          this.stack.push("{");
        }
        continue;
      }
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (ch === "\\") this.escaped = true;
        else if (ch === '"') {
          this.inString = false;
          if (this.stack.length === 1) {
            try {
              this.lastRootKey = JSON.parse(this.buf.slice(this.stringStart, this.scanned + 1)) as string;
            } catch {
              this.lastRootKey = "";
            }
          }
        }
        continue;
      }
      if (ch === '"') {
        this.inString = true;
        this.stringStart = this.scanned;
      } else if (ch === "{" || ch === "[") {
        this.stack.push(ch);
        if (ch === "[" && this.stack.length === 2 && this.lastRootKey === "claims") this.claimsDepth = 2;
        if (ch === "{" && this.claimsDepth === 2 && this.stack.length === 3) this.claimStart = this.scanned;
      } else if (ch === "}" || ch === "]") {
        this.stack.pop();
        if (ch === "}" && this.claimStart >= 0 && this.stack.length === 2) {
          out.push(this.parseClaim(this.buf.slice(this.claimStart, this.scanned + 1)));
          this.claimStart = -1;
        } else if (ch === "]" && this.stack.length === 1) {
          this.claimsDepth = -1;
        }
      }
    }
    return out;
  }

  private parseClaim(slice: string): RawClaim {
    let v: unknown;
    try {
      v = JSON.parse(slice);
    } catch {
      throw new ClaimStreamError("malformed claim JSON");
    }
    if (!isRawClaim(v)) throw new ClaimStreamError("claim has the wrong shape");
    return v;
  }

  end(): { status: "answered" | "partial" | "insufficient"; missing: string | null } {
    const from = this.buf.indexOf("{");
    const to = this.buf.lastIndexOf("}");
    if (from < 0 || to < from) throw new ClaimStreamError("no JSON object in the answer");
    let v: unknown;
    try {
      v = JSON.parse(this.buf.slice(from, to + 1));
    } catch {
      throw new ClaimStreamError("malformed answer JSON");
    }
    const o = v as { status?: unknown; missing?: unknown; claims?: unknown };
    if (o.status !== "answered" && o.status !== "partial" && o.status !== "insufficient") {
      throw new ClaimStreamError("invalid status");
    }
    if (!Array.isArray(o.claims)) throw new ClaimStreamError("claims is not an array");
    if (o.missing !== undefined && typeof o.missing !== "string") throw new ClaimStreamError("invalid missing");
    return { status: o.status, missing: o.missing ? o.missing : null };
  }
}
