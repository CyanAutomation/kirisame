export type OperationNavigationItem = {
  operationId: string;
  method: string;
  path: string;
  summary: string;
};

type OperationCardContent = OperationNavigationItem & {
  description: string;
  tags?: string[];
  responseMarkup: string;
};

export function renderOperationNavigation(operations: readonly OperationNavigationItem[]): string {
  const links = operations.map(({ operationId, method, path, summary }) => `
        <li><a href="#${escapeHtml(operationId)}">${escapeHtml(summary)} <span class="operation-nav-route">${escapeHtml(method)} ${escapeHtml(path)}</span></a></li>`).join("");

  return `<nav class="operation-nav" aria-label="Public HTTP operations">
      <h2>Jump to an operation</h2>
      <ul>${links}
      </ul>
    </nav>`;
}

export function renderOperationCard(operation: OperationCardContent): string {
  const tags = operation.tags?.length ? ` · ${escapeHtml(operation.tags.join(", "))}` : "";

  return `<article class="operation" aria-labelledby="${escapeHtml(operation.operationId)}">
      <div class="operation-title"><span class="method">${escapeHtml(operation.method)}</span><code class="route">${escapeHtml(operation.path)}</code><h2 id="${escapeHtml(operation.operationId)}">${escapeHtml(operation.summary)}</h2></div>
      <p class="operation-id">${escapeHtml(operation.operationId)}${tags}</p>
      <p>${escapeHtml(operation.description)}</p>
      <h3>Responses</h3>
      ${operation.responseMarkup}
    </article>`;
}

export function renderCodeBlock(id: string, label: string, content: string): string {
  const labelId = `${id}-label`;

  return `<figure class="code-example">
      <figcaption id="${escapeHtml(labelId)}">${escapeHtml(label)}</figcaption>
      <pre class="code-example-content" role="region" aria-labelledby="${escapeHtml(labelId)}" tabindex="0"><code>${escapeHtml(content)}</code></pre>
    </figure>`;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return character;
    }
  });
}
