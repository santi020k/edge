/**
 * Satteri hast plugin: wraps every Markdown table in a keyboard-focusable, labelled scroll region, so wide tables
 * scroll sideways on small screens instead of breaking words, and stay reachable without a mouse. Each region is
 * named after the heading above it. Repeated headings share a counter across the document.
 */
const textOf = (node) => {
  if (node.type === "text") {
    return node.value;
  }
  return (node.children ?? []).map((child) => textOf(child)).join("");
};

export function scrollableTables() {
  const tablesByHeading = new Map();
  let heading = "";
  let count = 0;
  return {
    element: {
      filter: ["h1", "h2", "h3", "h4", "h5", "h6", "table"],
      visit(node, context) {
        if (node.tagName !== "table") {
          heading = textOf(node).trim().replace(/\s+/gu, " ");
          return;
        }
        count += 1;
        const occurrence = (tablesByHeading.get(heading) ?? 0) + 1;
        tablesByHeading.set(heading, occurrence);
        const suffix = occurrence === 1 ? "(table)" : `(table ${occurrence})`;
        context.wrapNode(node, {
          children: [],
          properties: {
            ariaLabel: heading ? `${heading} ${suffix}` : `Table ${count}`,
            className: ["table-scroll"],
            role: "region",
            tabIndex: 0,
          },
          tagName: "div",
          type: "element",
        });
      },
    },
    name: "scrollable-tables",
  };
}
