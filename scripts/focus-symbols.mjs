// Suggest literal follow-up searches only when they reach other source files.
// A textual occurrence is not evidence of a call or even a shared definition.
export function relatedSymbols(seeds, terms, topic, bodies, shown) {
  const candidates = new Map();
  const queries = terms.map((t) => t.toLowerCase());
  const identifiers = /\b[a-zA-Z]\w{5,}\b/gu;
  for (const file of seeds) {
    const lines = bodies.get(file).split('\n');
    const nearby = new Set();
    lines.forEach((line, i) => {
      if (queries.some((q) => line.toLowerCase().includes(q)))
        for (let j = i - 5; j <= i + 5; j++) nearby.add(j);
    });
    lines.forEach((line, i) => {
      for (const id of line.match(identifiers) ?? []) {
        if (id.length > 100 || !/[a-z][A-Z]/u.test(id) || queries.includes(id.toLowerCase()))
          continue;
        const relevant = id
          .replace(/([a-z])([A-Z])/gu, '$1 $2')
          .toLowerCase()
          .split(' ')
          .some((word) => topic.has(word));
        if (!relevant && !nearby.has(i)) continue;
        if (!candidates.has(id)) candidates.set(id, { id, relevant, near: new Set(), hits: [] });
        if (nearby.has(i)) candidates.get(id).near.add(file);
      }
    });
  }
  if (!candidates.size) return [];
  // Only ASCII identifiers from the lexer enter the expression. Avoid allocating
  // every identifier in every source file just to intersect two small lists.
  const pattern =
    candidates.size <= 1000
      ? new RegExp('\\b(?:' + [...candidates.keys()].join('|') + ')\\b', 'gu')
      : identifiers;
  for (const [file, body] of bodies) {
    if (file.startsWith('tests/') || file.startsWith('docs/')) continue;
    for (const id of new Set(body.match(pattern))) {
      const item = candidates.get(id);
      if (item) item.hits.push(file);
    }
  }
  const ranked = [];
  for (const { id, relevant, hits, near } of candidates.values()) {
    if (hits.length < 2 || hits.length > 18) continue;
    const extra = hits.filter((file) => !shown.has(file));
    if (!extra.length) continue;
    const score =
      4 * near.size +
      4 * Number(relevant) +
      Math.min(3, extra.length) +
      Math.min(4, hits.length - extra.length) -
      Math.log2(hits.length);
    ranked.push({ id, score, extra, relevant, near: near.size });
  }
  ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  // Reserve room for names from the topic as well as names found close
  // to several matching lines. The latter can be incidental local state.
  const topical = ranked.filter((row) => row.relevant);
  const nearby = ranked.filter((row) => row.near >= 2 && row.id.length >= 8).slice(0, 2);
  const lines = [];
  const selected = [...new Set([...nearby, ...topical])].slice(0, 3);
  if (!selected.length && ranked.length) selected.push(ranked[0]);
  for (const { id, extra, near } of selected) {
    const fresh = extra
      .filter((file) => !shown.has(file))
      .map((file) => ({ file, count: bodies.get(file).split(id).length - 1 }))
      .sort((a, b) => b.count - a.count);
    if (!fresh.length) continue;
    lines.push('  ' + id + ' (' + fresh.length + ')');
    for (const { file, count } of fresh.slice(0, near >= 2 ? 3 : 2)) {
      lines.push('    ' + file);
      shown.add(file);
      if (count === 1) break;
    }
  }
  return lines.length ? ['\n후속 검색어 · 추가 일치 후보', ...lines] : [];
}
