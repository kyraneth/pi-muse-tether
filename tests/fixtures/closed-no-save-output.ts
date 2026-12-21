// Synthetic Pi read payloads captured with the official 1.5.0 client. The
// closed wrapper fit entirely in visibleOutput without truncated/outputRef.
const lines = Array.from({length:1200}, (_,i) =>
  `sample-${String(i).padStart(4,"0")} orchard marble mica shade lar\n`).join("");
const single = "sample-orchard marble mica shade larch ".repeat(1200);
export const closedFooter = "\n</truncated-output>";
export const closedHeader = (size:number) => `<truncated-output>\nOutput too large (${size}KB). It was not saved, so only the first 31.8KB are shown; the rest was dropped. If the tool can page or filter its results, call it again for the part you need.\n\n`;
// In all three captures: 202 header bytes, 32,542 source bytes, then 20 footer
// bytes. These are fixture observations, not rules the receipt uses to cut.
export const closedCut = 32542;
export const closedNoSave = [
  {label:"33 KiB multiline",size:33,text:lines.slice(0,33792),hash:"a8b047ecf3e52c4365f938cc34faff82e789db1e7303b9424e43b0597bfd7dd2"},
  {label:"40 KiB multiline",size:40,text:lines.slice(0,40960),hash:"04e34cf4b2a750982ba33339492f8a2177c1b73e50fe81777de6706d31e10586"},
  {label:"40 KiB single line",size:40,text:single.slice(0,40960),hash:"bc9914cd85dc084e79734aec546a4948217fa0320e4faf2ee2e73bd3d2c4a181"},
].map(f => ({...f,visible:closedHeader(f.size)+f.text.slice(0,closedCut)+closedFooter}));
