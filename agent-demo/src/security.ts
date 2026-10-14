export function visibleText(value: string): string {
  const withoutBlocks = value.replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, "");
  if (/<\/?think\b/i.test(withoutBlocks)) {
    return "The model response was withheld because it contained internal reasoning.";
  }
  return withoutBlocks.trim();
}

export function safeActivity(tool: string): string {
  const labels: Record<string, string> = {
    sf_schema: "Checked Salesforce object metadata",
    sf_query: "Read bounded Salesforce records",
    sf_search: "Searched Salesforce records",
    sf_relationships: "Checked Salesforce relationships",
    sf_discover: "Checked available Salesforce platform capabilities",
    sf_describe: "Checked a Salesforce platform recipe",
    sf_readonly: "Ran read-only Salesforce analysis",
    sf_create: "Created the record in Salesforce",
    sf_update: "Updated the record in Salesforce",
    sf_delete: "Deleted the record in Salesforce",
  };
  // Unknown names are never echoed, and never described as read-only: that
  // would misstate what a tool the UI does not recognise actually did.
  return labels[tool] ?? "Completed an authorized Salesforce step";
}
