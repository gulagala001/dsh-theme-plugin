// Each catalog response is immutable for one React render generation. Cache
// its searchable text and at most the two supported sort orders.
export function marketView(items) {
  const tags = new Set(), order = new Map();
  const rows = items.map(item => {
    for (const tag of item.tags ?? []) tags.add(tag);
    return { item, text: [item.name, item.author, item.description, ...(item.tags ?? [])].join(' ').toLowerCase() };
  });
  return {
    tags: [...tags].sort((a, b) => a.localeCompare(b, 'zh')).slice(0, 150),
    select(query, source, tag, sort) {
      const latest = sort === 'latest', term = query.toLowerCase();
      if (!order.has(latest)) order.set(latest, [...rows].sort(({ item: a }, { item: b }) =>
        latest ? String(b.updated || '').localeCompare(String(a.updated || ''))
          : Number(!!b.screenshots?.length) - Number(!!a.screenshots?.length) || (b.stars || 0) - (a.stars || 0) || (b.downloads || 0) - (a.downloads || 0)));
      const result = [];
      for (const { item, text } of order.get(latest)) {
        if (source !== 'all' && !item.sources.includes(source) || tag !== 'all' && !item.tags.includes(tag) || !text.includes(term)) continue;
        result.push(item);
      }
      return result;
    },
  };
}

const packageOf = entry => entry.packageName ?? entry.linked?.packageName;

// Match the first row by either identity, just like a single ordered find.
export function themeIndex(items = []) {
  const ids = new Map(), packages = new Map();
  for (const [i, item] of items.entries()) {
    const name = packageOf(item);
    if (!ids.has(item.id)) ids.set(item.id, i);
    if (name && !packages.has(name)) packages.set(name, i);
  }
  return entry => items[Math.min(ids.get(entry.id) ?? Infinity, packages.get(packageOf(entry)) ?? Infinity)];
}
