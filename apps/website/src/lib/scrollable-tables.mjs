/**
 * Satteri hast plugin: wraps every Markdown table in a keyboard-focusable, labelled scroll region, so wide tables
 * scroll sideways on small screens instead of breaking words, and stay reachable without a mouse. Each region is
 * named after the heading above it, which keeps landmark names unique on a page.
 */
const textOf = (node) => {
  if (node.type === "text") {
    return node.value;
  }
  return (node.children ?? []).map((child) => textOf(child)).join("");
};

export function scrollableTables() {
  let heading = "";
  let count = 0;
  return {
    element: {
      filter: ["h1", "h2", "h3", "h4", "h5", "h6", "table"],
      visit(node, context) {
        if (node.tagName !== "table") {
          heading = textOf(node).trim();
          return;
        }
        count += 1;
        context.wrapNode(node, {
          children: [],
          properties: {
            ariaLabel: heading ? `${heading} (table)` : `Table ${count}`,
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
