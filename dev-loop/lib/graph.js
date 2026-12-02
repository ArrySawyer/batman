// Tarjan's strongly connected components: the ids that sit on a cycle of `graph` (id -> ids it waits on).
// Edges to ids outside the graph are ignored.
export function cyclicIds(graph) {
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const cyclic = new Set();
  let counter = 0;
  const visit = (id) => {
    index.set(id, counter);
    low.set(id, counter);
    counter += 1;
    stack.push(id);
    onStack.add(id);
    for (const next of graph.get(id) ?? []) {
      if (!graph.has(next)) continue;
      if (!index.has(next)) {
        visit(next);
        low.set(id, Math.min(low.get(id), low.get(next)));
      } else if (onStack.has(next)) {
        low.set(id, Math.min(low.get(id), index.get(next)));
      }
    }
    if (low.get(id) === index.get(id)) {
      const component = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        component.push(member);
      } while (member !== id);
      if (component.length > 1 || (graph.get(id) ?? []).includes(id)) component.forEach((c) => cyclic.add(c));
    }
  };
  for (const id of graph.keys()) if (!index.has(id)) visit(id);
  return cyclic;
}
