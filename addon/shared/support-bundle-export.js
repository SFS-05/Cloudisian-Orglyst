/** Applies the report's section checkboxes without mutating the collected bundle. */
export function filterSupportBundleSections(bundle, includes = {}) {
  if (!bundle) return null;
  return {...bundle,
    sections: Object.fromEntries(Object.entries(bundle.sections || {})
      .filter(([key]) => includes[key] !== false)
      .map(([key, section]) => [key, {...section, included: true}]))};
}

function escapeCsvCell(value) {
  const text = String(value ?? "");
  // Prevent spreadsheet applications from evaluating user-provided report text as a formula.
  const safe = /^\s*[=+@-]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, "\"\"")}"`;
}

/** Flat, RFC 4180-style export with one row per report value. */
export function supportBundleCsv(bundle, safetyScan = value => value) {
  const rows = [["Section", "Field", "Value"],
    ["Report", "Schema version", bundle.schemaVersion],
    ["Report", "Generated", bundle.generatedAt],
    ["Report", "Redaction", bundle.redactionApplied ? "On" : "Off"]];
  for (const [key, item] of Object.entries(bundle.sections || {})) {
    if (!item?.included) continue;
    const title = item.label || key;
    if (item.error) rows.push([title, "Error", item.error]);
    else if (Array.isArray(item.data)) {
      if (!item.data.length) rows.push([title, "", "None"]);
      item.data.forEach((entry, index) => {
        if (entry && typeof entry === "object") {
          Object.entries(entry).forEach(([field, value]) => rows.push([title, `${index + 1}. ${field}`, typeof value === "object" ? JSON.stringify(value) : value]));
        } else rows.push([title, String(index + 1), entry]);
      });
    } else if (item.data && typeof item.data === "object") {
      Object.entries(item.data).forEach(([field, value]) => rows.push([title, field, typeof value === "object" ? JSON.stringify(value) : value]));
    } else rows.push([title, "", item.data ?? "Not available"]);
  }
  return `\uFEFF${safetyScan(rows.map(row => row.map(escapeCsvCell).join(",")).join("\r\n"))}`;
}

function pdfEscape(value) {
  return String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** Creates a compact, paginated PDF from the already-redacted report text. */
export function buildSupportPdf(markdown) {
  const width = 595;
  const height = 842;
  const left = 48;
  const right = width - left;
  const pages = [];
  let page = [];
  let y = 752;
  const newPage = () => { page = []; pages.push(page); y = 780; };
  const drawText = (text, font, size, color, x = left) => {
    page.push(`BT /${font} ${size} Tf ${color} rg 1 0 0 1 ${x} ${y} Tm (${pdfEscape(text)}) Tj ET`);
  };
  const addLine = (text, font = "F1", size = 9, color = "0.16 0.20 0.25", indent = 0) => {
    const max = Math.max(28, Math.floor((right - left - indent) / (size * 0.51)));
    const words = String(text).split(/\s+/);
    const lines = [];
    let current = "";
    words.forEach(word => {
      if (word.length > max) {
        if (current) lines.push(current);
        current = "";
        for (let index = 0; index < word.length; index += max) lines.push(word.slice(index, index + max));
      } else if (current && `${current} ${word}`.length > max) {
        lines.push(current);
        current = word;
      } else current = current ? `${current} ${word}` : word;
    });
    if (current) lines.push(current);
    lines.forEach(line => {
      if (y < 54) newPage();
      drawText(line, font, size, color, left + indent);
      y -= size + 5;
    });
  };
  newPage();
  drawText("Orglyst Support Bundle", "F2", 20, "0.13 0.17 0.23");
  y -= 30;
  String(markdown || "").split("\n").slice(1).forEach(line => {
    const trimmed = line.trim();
    if (!trimmed) { y -= 5; return; }
    if (trimmed.startsWith("## ")) {
      if (y < 85) newPage();
      y -= 5;
      page.push(`0.84 0.87 0.90 RG 0.7 w ${left} ${y + 9} m ${right} ${y + 9} l S`);
      addLine(trimmed.slice(3), "F2", 12, "0.13 0.17 0.23");
    } else {
      addLine(trimmed.replace(/^-\s*/, "").replace(/\*\*/g, ""), "F1", 9, "0.20 0.24 0.29", trimmed.startsWith("-") ? 8 : 0);
    }
  });
  const objects = [];
  const pageIds = pages.map((_, index) => 5 + (index * 2));
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>";
  pages.forEach((commands, index) => {
    const pageId = pageIds[index];
    const contentId = pageId + 1;
    commands.push(`0.84 0.87 0.90 RG 0.6 w ${left} 38 m ${right} 38 l S`);
    commands.push(`BT /F1 8 Tf 0.48 0.52 0.57 rg 1 0 0 1 ${left} 22 Tm (${pdfEscape(`Page ${index + 1} of ${pages.length}`)}) Tj ET`);
    const content = commands.join("\n");
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let id = 1; id < objects.length; id += 1) { offsets[id] = pdf.length; pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`; }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) pdf += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return pdf;
}
