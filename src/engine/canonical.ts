// Canonical JSON: object keys sorted (UTF-16 code unit order), no whitespace.
// Same value rules as JSON.stringify: undefined / function / symbol properties are omitted,
// and become null inside arrays; non-finite numbers become null. BigInt and cycles throw.

export function canonicalJson(v: unknown): string {
  return encode(v, new Set<object>(), false) ?? 'null';
}

function encode(v: unknown, seen: Set<object>, inArray: boolean): string | undefined {
  switch (typeof v) {
    case 'string':
      return JSON.stringify(v);
    case 'number':
      return Number.isFinite(v) ? JSON.stringify(v) : 'null';
    case 'boolean':
      return v ? 'true' : 'false';
    case 'bigint':
      throw new TypeError('canonicalJson: BigInt is not serialisable');
    case 'undefined':
    case 'function':
    case 'symbol':
      return inArray ? 'null' : undefined;
    default:
      break;
  }
  if (v === null) return 'null';
  const obj = v as object;
  if (seen.has(obj)) throw new TypeError('canonicalJson: cyclic value');
  seen.add(obj);
  let out: string;
  if (Array.isArray(obj)) {
    out = '[' + obj.map((x) => encode(x, seen, true) ?? 'null').join(',') + ']';
  } else {
    const rec = obj as Record<string, unknown>;
    const parts: string[] = [];
    for (const k of Object.keys(rec).sort()) {
      const enc = encode(rec[k], seen, false);
      if (enc !== undefined) parts.push(JSON.stringify(k) + ':' + enc);
    }
    out = '{' + parts.join(',') + '}';
  }
  seen.delete(obj);
  return out;
}
