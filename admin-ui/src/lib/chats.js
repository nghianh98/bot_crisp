// Conversations: all replies of one customer's conversation are shown as one entry.

/**
 * `list` = bot replies, newest first (the order Conversations shows them).
 * → [{ key, items }]: one entry per customer (Crisp conversation), entries ordered by their newest reply, the replies inside
 * an entry oldest first (the order the customer wrote them). A reply with no conversation id (from the old report) stays an
 * entry of its own.
 */
export function groupByChat(list) {
  const groups = new Map();
  for (const x of list) {
    const key = x.sid || `#${x.id}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, items: [] }));
    g.items.push(x);
  }
  return [...groups.values()].map((g) => ({ ...g, items: g.items.slice().reverse() }));
}
