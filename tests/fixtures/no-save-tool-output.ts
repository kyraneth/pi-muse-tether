// Reduced from an official-client wire capture of a synthetic 273,247-byte
// tool result matching the size and line shape of a failing result.
// Keep the exact observed wrapper, first JSON boundary, total and view sizes.
export const header = "<truncated-output>\nOutput too large (266.8KB). It was not saved, so only the first 97.4KB are shown; the rest was dropped. If the tool can page or filter its results, call it again for the part you need.\n\n";
const first = '{\n  "entry": {\n    "type": "synthetic",\n    "id": "example",\n    "text": "';
const cut = 65536 - Buffer.byteLength(header + "…");
const last = '"\n  }\n}\n';
export const projection = first + "x".repeat(273247 - Buffer.byteLength(first + last)) + last;
export const visible = header + projection.slice(0, cut) + "…";
export const omittedOffset = cut;
