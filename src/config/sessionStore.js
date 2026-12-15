/**
 * Session persistence with serialized read-modify-write.
 *
 * Sessions live in a memento (workspaceState or globalState) as one array.
 * Several chats can save at the same time — each save reads the array,
 * mutates its own entry and writes the whole array back. Without
 * serialization the second writer would resurrect a stale copy of every
 * other session (and could drop the first writer's save entirely).
 *
 * `mutateSessions` chains every mutation onto a single promise queue, so
 * mutations are applied one at a time in call order. The memento is injected
 * so this module stays testable without `vscode`.
 */

/** @type {Promise<void>} */
let _queue = Promise.resolve();

/**
 * @typedef {Object} SessionMemento
 * @property {(key: string, defaultValue?: any) => any} get
 * @property {(key: string, value: any) => Thenable<void>} update
 */

/**
 * Run `fn` against the latest stored session array and persist its result.
 *
 * `fn` receives a copy of the stored array and returns the array to persist,
 * or nothing to persist the copy it was given (mutated in place). It must not
 * await anything else — the queue holds the sessions lock for the duration of
 * the call.
 *
 * @template T
 * @param {SessionMemento} memento
 * @param {string} key - Memento key holding the session array.
 * @param {(sessions: Array<any>) => (Array<any> | void)} fn
 * @returns {Promise<Array<any>>} The persisted array.
 */
function mutateSessions(memento, key, fn) {
  /** @type {Promise<Array<any>>} */
  const run = _queue.then(async () => {
    const current = memento.get(key, []);
    const work = Array.isArray(current) ? current.slice() : [];
    const next = fn(work) || work;
    await memento.update(key, next);
    return next;
  });
  // Keep the chain alive even when a mutation throws — a rejected queue would
  // deadlock every later save.
  _queue = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Wait for every queued session mutation to settle. Used on shutdown and by
 * tests; never rejects.
 * @returns {Promise<void>}
 */
function whenIdle() {
  return _queue;
}

/**
 * Reset the internal queue. Test-only helper.
 * @returns {void}
 */
function _resetQueue() {
  _queue = Promise.resolve();
}

/**
 * Copy a session's persisted fields into place, creating the entry when it
 * does not exist yet.
 *
 * @param {Array<any>} sessions - Array to mutate in place.
 * @param {string} sessionId
 * @param {Record<string, any>} fields - Fields written over the stored entry.
 * @returns {any} The written session entry.
 */
function upsertSession(sessions, sessionId, fields) {
  let session = sessions.find((s) => s && s.id === sessionId);
  if (session) {
    Object.assign(session, fields);
    return session;
  }
  session = { id: sessionId, ...fields };
  sessions.push(session);
  return session;
}

/**
 * Generate a random UUID v4 string, used as a session id.
 * @returns {string}
 */
function newSessionId() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/**
 * Build a chat title from the first user message of a conversation. Both save
 * paths (first message and re-save) use this so titles stay stable.
 *
 * @param {Array<{ role: string, content?: unknown }>} conversation
 * @returns {string}
 */
function titleFromConversation(conversation) {
  const firstUser = (conversation || []).find((m) => m && m.role === "user" && m.synthetic !== true);
  const text = firstUser && typeof firstUser.content === "string" ? firstUser.content : "";
  const title = text.slice(0, 50).replace(/\n/g, " ").trim();
  return title || "Chat";
}

/**
 * Drop sessions that have no messages. Keeps the list free of placeholders
 * created by "new chat" flows.
 *
 * @param {Array<any>} sessions
 * @returns {Array<any>}
 */
function withoutEmptySessions(sessions) {
  return (Array.isArray(sessions) ? sessions : []).filter((s) => s && Array.isArray(s.messages) && s.messages.length > 0);
}

/** @typedef {{ id: string, parentSessionId?: string, scope?: string }} SessionLink */
/** @template T @typedef {T & { children: SessionTreeNode<T>[] }} SessionTreeNode */

/**
 * Resolve links only to existing parents in the same scope. Untagged sessions
 * (from a single memento) share their own scope.
 * @template {SessionLink} T
 * @param {readonly T[]} sessions
 * @returns {Map<T, T>}
 */
function resolveSessionParents(sessions) {
  /** @type {Map<string | undefined, Map<string, T>>} */
  const byScope = new Map();
  for (const session of sessions) {
    if (!session || typeof session.id !== "string" || !session.id) continue;
    let byId = byScope.get(session.scope);
    if (!byId) {
      byId = new Map();
      byScope.set(session.scope, byId);
    }
    if (!byId.has(session.id)) byId.set(session.id, session);
  }

  /** @type {Map<T, T>} */
  const parents = new Map();
  for (const session of sessions) {
    if (!session || typeof session.id !== "string" || !session.id || !session.parentSessionId) continue;
    const parent = byScope.get(session.scope)?.get(session.parentSessionId);
    if (parent) parents.set(session, parent);
  }
  return parents;
}

/**
 * Build a forest of shallow session copies, preserving input order among roots
 * and siblings. Promote orphans and cycle members to roots without dropping
 * their non-cyclic children or changing any stored links.
 * @template {SessionLink} T
 * @param {readonly T[]} sessions
 * @returns {SessionTreeNode<T>[]}
 */
function buildSessionTree(sessions) {
  /** @type {SessionTreeNode<T>[]} */
  const nodes = sessions.filter((session) => session && typeof session.id === "string" && session.id)
    .map((session) => ({ ...session, children: [] }));
  const parents = resolveSessionParents(nodes);
  const checked = new Set();
  for (const node of nodes) {
    const path = new Set();
    /** @type {SessionTreeNode<T> | undefined} */
    let current = node;
    while (current && !checked.has(current) && !path.has(current)) {
      path.add(current);
      current = parents.get(current);
    }
    if (current && path.has(current)) {
      // Remove only the cycle's edges, not the branches that lead into it.
      let member = current;
      do {
        const parent = parents.get(member);
        parents.delete(member);
        member = parent;
      } while (member && member !== current);
    }
    for (const member of path) checked.add(member);
  }

  /** @type {SessionTreeNode<T>[]} */
  const roots = [];
  for (const node of nodes) {
    const parent = parents.get(node);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/**
 * Collect existing roots and all descendants reachable via same-scope links.
 * Missing root IDs are ignored. Each session is visited at most once, even
 * with overlapping roots or a cycle in storage.
 * @template {SessionLink} T
 * @param {readonly T[]} sessions
 * @param {Iterable<string>} rootIds
 * @returns {Set<string>}
 */
function collectSessionSubtreeIds(sessions, rootIds) {
  const roots = new Set(rootIds);
  /** @type {Map<T, T[]>} */
  const children = new Map();
  for (const [child, parent] of resolveSessionParents(sessions)) {
    const siblings = children.get(parent);
    if (siblings) siblings.push(child);
    else children.set(parent, [child]);
  }

  const pending = sessions.filter((session) => session && roots.has(session.id));
  const visited = new Set();
  const ids = new Set();
  while (pending.length > 0) {
    const session = pending.pop();
    if (!session || visited.has(session)) continue;
    visited.add(session);
    ids.add(session.id);
    for (const child of children.get(session) ?? []) pending.push(child);
  }
  return ids;
}

module.exports = {
  mutateSessions,
  whenIdle,
  upsertSession,
  newSessionId,
  titleFromConversation,
  withoutEmptySessions,
  buildSessionTree,
  collectSessionSubtreeIds,
  _resetQueue,
};
