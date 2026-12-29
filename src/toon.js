// Minimal TOON encoder (https://toonformat.dev): objects, tabular arrays, primitive arrays.
const isPrim = (v) => v === null || ["string", "number", "boolean"].includes(typeof v);

function quote(s, delim = ",") {
  const needs =
    s === "" || s !== s.trim() || /[:"\\\[\]{}\n\r\t]/.test(s) || s.includes(delim) ||
    s.startsWith("-") || /^(true|false|null)$/.test(s) || /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s);
  return needs ? JSON.stringify(s) : s;
}

const prim = (v) => (v === null || v === undefined ? "null" : typeof v === "string" ? quote(v) : String(v));
const key = (k) => (/^[A-Za-z_][\w.]*$/.test(k) ? k : JSON.stringify(k));

function lines(name, v, ind) {
  const pad = "  ".repeat(ind);
  const k = name === null ? "" : key(name);
  if (isPrim(v) || v === undefined) return [`${pad}${k}: ${prim(v)}`];
  if (Array.isArray(v)) {
    if (v.length === 0) return [`${pad}${k}[0]:`];
    if (v.every(isPrim)) return [`${pad}${k}[${v.length}]: ${v.map(prim).join(",")}`];
    const first = v[0];
    const cols = !isPrim(first) && !Array.isArray(first) ? Object.keys(first) : null;
    if (cols && v.every((r) => r && typeof r === "object" && !Array.isArray(r) &&
        Object.keys(r).length === cols.length && cols.every((c) => c in r && isPrim(r[c])))) {
      return [`${pad}${k}[${v.length}]{${cols.map(key).join(",")}}:`,
        ...v.map((r) => `${pad}  ${cols.map((c) => prim(r[c])).join(",")}`)];
    }
    const out = [`${pad}${k}[${v.length}]:`];
    for (const item of v) {
      const sub = lines(null, item, ind + 2);
      if (isPrim(item)) out.push(`${pad}  - ${prim(item)}`);
      else { sub[0] = `${pad}  - ${sub[0].trimStart()}`; out.push(...sub); }
    }
    return out;
  }
  const entries = Object.entries(v).filter(([, x]) => x !== undefined);
  if (name === null) return entries.flatMap(([a, b]) => lines(a, b, ind));
  return [`${pad}${k}:`, ...entries.flatMap(([a, b]) => lines(a, b, ind + 1))];
}

export const toon = (obj) => lines(null, obj, 0).join("\n");
