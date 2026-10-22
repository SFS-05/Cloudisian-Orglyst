/** Applies the report's section checkboxes without mutating the collected bundle. */
export function filterSupportBundleSections(bundle, includes = {}) {
  if (!bundle) return null;
  return {...bundle,
    sections: Object.fromEntries(Object.entries(bundle.sections || {})
      .filter(([key]) => includes[key] !== false)
      .map(([key, section]) => [key, {...section, included: true}]))};
}

export function supportBundleRedactionState(settings = {}) {
  const redactionOptions = {sensitiveTextMasked: settings.redact === true,
    recordIdsMasked: settings.maskRecordIds === true,
    orgIdMasked: settings.maskOrgId === true,
    usernameMasked: settings.maskUsername === true};
  return {redactionApplied: Object.values(redactionOptions).some(Boolean), redactionOptions};
}

export function supportBundleJson(bundle, safetyScan = value => value) {
  const json = JSON.stringify(bundle, null, 2);
  return bundle.redactionOptions?.sensitiveTextMasked ? safetyScan(json) : json;
}

function escapeCsvCell(value) {
  const text = String(value ?? "");
  // Prevent spreadsheet applications from evaluating user-provided report text as a formula.
  const safe = /^\s*[=+@-]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, "\"\"")}"`;
}

/** Flat, RFC 4180-style export with one row per report value. */
export function supportBundleCsv(bundle, safetyScan = value => value) {
  const rows = [["Section / Field", "Value"],
    ["Report", "Schema version", bundle.schemaVersion],
    ["Report", "Generated", bundle.generatedAt],
    ["Report", "Redaction applied", bundle.redactionApplied ? "Yes" : "No"],
    ...Object.entries(bundle.redactionOptions || {}).map(([key, enabled]) => ["Redaction filters", key, enabled ? "On" : "Off"])];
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
  const combinedRows = rows.map(([section, field, value]) => [field ? `${section} / ${field}` : section, value]);
  return `\uFEFF${safetyScan(combinedRows.map(row => row.map(escapeCsvCell).join(",")).join("\r\n"))}`;
}

function pdfEscape(value) {
  return String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** Creates a paginated, label/value PDF from the already-redacted report text. */
export function buildSupportPdf(markdown) {
  const width = 595;
  const height = 842;
  const left = 62;
  const right = width - left;
  const pages = [];
  let page = [];
  let y = height - 75;
  const newPage = () => {
    page = [];
    pages.push(page);
    y = height - 58;
    drawText("Orglyst Support Bundle", "F2", 11, "0.13 0.17 0.23");
    y -= 12;
    page.push(`0.84 0.87 0.90 RG 0.6 w ${left} ${y} m ${right} ${y} l S`);
    y -= 18;
  };
  const drawText = (text, font, size, color, x = left) => {
    page.push(`BT /${font} ${size} Tf ${color} rg 1 0 0 1 ${x} ${y} Tm (${pdfEscape(text)}) Tj ET`);
  };
  const wrapText = (value, maxChars) => {
    const words = String(value ?? "").split(/\s+/).filter(Boolean);
    const lines = [];
    let current = "";
    words.forEach(word => {
      if (word.length > maxChars) {
        if (current) lines.push(current);
        current = "";
        for (let index = 0; index < word.length; index += maxChars) lines.push(word.slice(index, index + maxChars));
      } else if (current && `${current} ${word}`.length > maxChars) {
        lines.push(current);
        current = word;
      } else current = current ? `${current} ${word}` : word;
    });
    if (current) lines.push(current);
    return lines.length ? lines : [""];
  };
  const drawWrapped = (value, font, size, color, x, maxWidth, leading = 14) => {
    const lines = wrapText(value, Math.max(12, Math.floor(maxWidth / (size * 0.5))));
    lines.forEach(line => {
      if (y < 48) newPage();
      drawText(line, font, size, color, x);
      y -= leading;
    });
    return lines.length;
  };
  const sections = [];
  const metadata = {};
  let currentSection = null;
  const parseJsonRow = (value, index) => {
    let item;
    try { item = JSON.parse(value); } catch (_) { return null; }
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (item.at) {
      const details = [];
      if (item.type === "page navigation") {
        details.push(`Visited ${item.pageType || "unknown"} page`);
        if (item.objectApiName) details.push(item.objectApiName);
      } else {
        [item.feature, item.type, item.pageType, item.objectApiName, item.status, item.code, item.message, item.recordId]
          .filter(value => value != null && value !== "")
          .forEach(value => details.push(String(value)));
      }
      return {label: item.at, value: details.join(" | ") || "Activity"};
    }
    const labelKey = ["label", "name", "apiName", "title"].find(key => item[key] != null);
    const label = labelKey ? String(item[labelKey]) : `Item ${index + 1}`;
    const valueText = Object.entries(item).filter(([key]) => key !== labelKey)
      .map(([key, entry]) => `${key}: ${typeof entry === "object" ? JSON.stringify(entry) : entry}`)
      .join(" | ");
    return {label, value: valueText || "Details available"};
  };
  String(markdown || "").split("\n").forEach(rawLine => {
    const line = rawLine.trim();
    if (!line) return;
    if (line.startsWith("## ")) {
      currentSection = {title: line.slice(3), rows: []};
      sections.push(currentSection);
      return;
    }
    if (line.startsWith("# ")) return;
    if (!currentSection) {
      const entry = line.match(/^-\s+([^:]+):\s*(.*)$/);
      if (entry) metadata[entry[1]] = entry[2];
      return;
    }
    const keyed = line.match(/^-\s+\*\*(.+?):\*\*\s*(.*)$/);
    if (keyed) {
      currentSection.rows.push({label: keyed[1], value: keyed[2]});
      return;
    }
    const bullet = line.replace(/^-\s*/, "").replace(/\*\*/g, "");
    if (bullet === "None") {
      currentSection.rows.push({label: "", value: "None"});
      return;
    }
    const jsonRow = parseJsonRow(bullet, currentSection.rows.length);
    if (jsonRow) {
      currentSection.rows.push(jsonRow);
      return;
    }
    const divider = bullet.indexOf(" · ");
    if (divider >= 0) currentSection.rows.push({label: bullet.slice(0, divider), value: bullet.slice(divider + 3)});
    else currentSection.rows.push({label: "", value: bullet});
  });

  pages.push(page);
  drawText("Orglyst Support Bundle", "F2", 22, "0.12 0.16 0.22");
  y -= 24;
  const metaColor = "0.42 0.45 0.50";
  const firstMeta = [`Schema version ${metadata["Schema version"] || "Not available"}`,
    metadata.Generated ? `Generated ${metadata.Generated}` : null].filter(Boolean).join("  |  ");
  drawWrapped(firstMeta, "F1", 9.5, metaColor, left, right - left, 14);
  const redactionMeta = [`Redaction: ${metadata.Redaction || "off"}`,
    metadata["Sensitive text masked"] != null ? `Text masked: ${metadata["Sensitive text masked"]}` : null,
    metadata["Record IDs masked"] != null ? `Record IDs masked: ${metadata["Record IDs masked"]}` : null,
    metadata["Org ID masked"] != null ? `Org ID masked: ${metadata["Org ID masked"]}` : null,
    metadata["Username masked"] != null ? `Username masked: ${metadata["Username masked"]}` : null]
    .filter(Boolean).join(" | ");
  drawWrapped(redactionMeta, "F1", 9.5, metaColor, left, right - left, 14);

  sections.forEach(section => {
    if (y < 82) newPage();
    y -= 18;
    drawText(section.title.toUpperCase(), "F2", 9.5, "0.42 0.45 0.50");
    y -= 11;
    page.push(`0.84 0.87 0.90 RG 0.6 w ${left} ${y + 5} m ${right} ${y + 5} l S`);
    y -= 11;
    const keyColumn = section.title.toLowerCase().includes("recent activity") ? 136 : 96;
    section.rows.forEach(row => {
      const labelLines = wrapText(row.label, Math.max(12, Math.floor(keyColumn / 5)));
      const valueLines = wrapText(row.value, Math.max(16, Math.floor((right - left - keyColumn) / 4.75)));
      const lineCount = Math.max(labelLines.length, valueLines.length, 1);
      if (y - (lineCount * 14) < 45) newPage();
      const muted = /^(not provided|none|not available)$/i.test(String(row.value).trim());
      const labelColor = "0.42 0.45 0.50";
      const valueColor = muted ? "0.58 0.61 0.66" : "0.12 0.16 0.22";
      for (let index = 0; index < lineCount; index += 1) {
        if (labelLines[index]) drawText(labelLines[index], "F1", 9.5, labelColor, left);
        if (valueLines[index]) drawText(valueLines[index], "F1", 9.5, valueColor, left + keyColumn);
        y -= 14;
      }
      y -= 4;
    });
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
