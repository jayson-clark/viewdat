# Viewdat Protocol: Tree Diffing

Server SDKs provide `diff(before, after)`, which returns the ops that turn one rendering of a node into another. A handler that can render a section both before and after a change (the cart before and after removing an item) sends a few targeted `update`, `insert`, `remove`, and `move` ops instead of a `replace` of the whole section. Moves keep component-local UI state (focus, scroll, input) that a `replace` would reset ([protocol §6](protocol.md#6-ops)).

Diffing is an SDK feature, not a wire feature: the result is an ordinary op batch, and clients can't tell a diffed batch from a hand-written one. The server stays stateless: it never stores what a client holds. The caller supplies both trees, and is responsible for `before` matching what the client shows. When it might not (the same section was changed since by another event or a channel batch), `replace` is the safe choice.

The algorithm is normative so that every SDK returns the same ops for the same trees, checked by the `diff` [conformance fixtures](conformance/README.md#diff-server-sdk-tree-diffing).

## 1. Inputs and output

- `before` and `after` are Nodes ([protocol §3](protocol.md#3-node)) as built by the SDK, before encoding. They may contain section references ([sections](sections.md)), which are compared as opaque values (§3).
- `before` MUST have an `id`, and `after`'s `id` MUST be absent or equal to it. Otherwise `diff` fails with an error (a programming error, not an op).
- The result is a list of ops, possibly empty. Applying it to a tree whose subtree at `before.id` equals `before` leaves that subtree equal to `after` (with `after.id` taken from `before` when absent).

**Equality.** Two values are equal when their canonical encodings are byte-identical ([protocol §1](protocol.md#1-conventions)): an optional field equal to its default is the same as an absent one (`visible: true`, `slot: "children"`), and an empty `props`, `children`, `slots`, or `on` is the same as an absent one.

## 2. Nodes that change place

The **place** of a node with an `id` is its nearest ancestor that has an `id` (its **parent** here) and the slot it is under at that ancestor: the slot of its own position when the parent is its direct parent, else the slot of the branch it is in (`"fallback"` for a fallback). Every node with an `id` has one, section references and nodes inside a `fallback` included, except the root. An id present in both trees whose place differs is **moved**.

A move to another parent or slot can't be expressed with ops without ordering hazards between subtrees, so the smallest subtree that contains every move is replaced whole:

1. In `before`, take the path of ids from the root down to the deepest common ancestor (by parents) of the moved ids' `before` parents. Do the same in `after` with their `after` parents.
2. The **replaced node** is the deepest id on the `before` path that is also on the `after` path. The root is on both, so there always is one.

Anything that crossed the replaced node's boundary would itself be moved and so push it higher: every other id keeps its place. When no id is moved there is no replaced node.

The result is the ops produced by visiting the root (§3).

## 3. Visiting a node

`visit(b, a)` compares two nodes with the same id and appends ops:

0. If `b` is the replaced node (§2), append `{ "op": "replace", "id": b.id, "node": a }` and stop.
1. If either is a section reference, or the `type`s differ, or the `fallback`s are unequal: if `b` and `a` are equal, append nothing; otherwise append `{ "op": "replace", "id": b.id, "node": a }` and stop.
2. Compute the **child lists** to compare: `children`, then every slot name present in either node, in ascending order of the names' UTF-16 code units. A slot absent from one node is an empty list there. A child list **is keyed** when every node in it, in both `b` and `a`, has an `id`. If any child list is unequal and not keyed, append `{ "op": "replace", "id": b.id, "node": a }` and stop.
3. Compute one `update` op for `b.id`, with only the members that changed:
   - `props`: every key whose value in `a` is unequal to (or missing from) `b`, set to `a`'s value; every key of `b` missing from `a`, set to `null`. Keys in ascending UTF-16 order.
   - `on`: the same rule over event names.
   - `visible`: `a`'s value (`true` when absent), when it is unequal to `b`'s.

   If any member is present, append `{ "op": "update", "id": b.id, ... }`.
4. For each unequal child list, in the order of step 2, append the list's ops (§4).
5. For each child list, in the order of step 2, and for each node of `a`'s list in order that is also in `b`'s list (by id), call `visit` with the two nodes.

## 4. Diffing a keyed child list

For the list `B` (from `b`) and `A` (from `a`) under parent `p` and slot `s`. The ops carry `"parent": p` and, when `s` isn't `"children"`, `"slot": s`.

1. **Removals.** For each node of `B` whose id isn't in `A`, in `B`'s order, append `{ "op": "remove", "id": id }`. Let `R` be `B` without those nodes, in order.
2. **Stable nodes.** Let `K` be the nodes of `A` whose ids are in `R`, in `A`'s order, and `pos(k)` the index of `k`'s id in `R`. Compute `L`, a longest strictly increasing subsequence of `pos` over `K`, with this procedure (so every SDK picks the same one when there are several):

   ```
   tails = []          // tails[j]: index into K of the smallest tail of an increasing run of length j+1
   prev = [none] * len(K)
   for i in 0 .. len(K)-1:
       j = the smallest index with pos(K[tails[j]]) >= pos(K[i]), or len(tails) if none
       if j > 0: prev[i] = tails[j-1]
       if j == len(tails): append i to tails  else: tails[j] = i
   L = []; i = last element of tails (if any)
   while i is not none: prepend K[i] to L; i = prev[i]
   ```

   Nodes of `K` in `L` stay where they are. The others are **moved**.
3. **Placement.** Walk `A` from the start. For the node at index `i`, its position `at` is `"start"` when `i` is 0 and `{ "after": A[i-1].id }` otherwise.
   - A run of consecutive nodes whose ids aren't in `R` is one `{ "op": "insert", "parent": p, "at": <position of the run's first node>, "nodes": [...] }`.
   - A moved node is `{ "op": "move", "id": id, "parent": p, "at": <its position> }`.
   - A stable node appends nothing.

Ops are applied in order, so each `at` names a sibling already in its final place: either a stable node or a node placed earlier in the walk.

## 5. Example

```jsonc
// before
{ "type": "List", "id": "cart-items", "children": [
  { "type": "Row", "id": "tee",   "props": { "qty": 1 } },
  { "type": "Row", "id": "mug",   "props": { "qty": 1 } },
  { "type": "Row", "id": "socks", "props": { "qty": 2 } } ] }
// after: mug removed, socks' quantity changed, a cap added first
{ "type": "List", "id": "cart-items", "children": [
  { "type": "Row", "id": "cap",   "props": { "qty": 1 } },
  { "type": "Row", "id": "tee",   "props": { "qty": 1 } },
  { "type": "Row", "id": "socks", "props": { "qty": 3 } } ] }
// diff
[ { "op": "remove", "id": "mug" },
  { "op": "insert", "parent": "cart-items", "at": "start", "nodes": [ { "type": "Row", "id": "cap", "props": { "qty": 1 } } ] },
  { "op": "update", "id": "socks", "props": { "qty": 3 } } ]
```
