# Graphify

Repository graph strategy for this checkout. The full code graph is large
(about 4,800 nodes and 14,000 edges, roughly 5.7 MB of JSON), so it is not
tracked in this repository. Use the external family graph instead.

## External graphs

Canonical per-repository source graph:

```text
/root/.local/share/graphify-families/pi-agent/repos/pi-extensible-workflows/graphify-out/graph.json
```

Merged family view:

```text
/root/.local/share/graphify-families/pi-agent/family-graph.json
```

Run these commands from the repository root with an explicit graph path.

```sh
graphify query "Where is the workflow runtime defined?" --graph /root/.local/share/graphify-families/pi-agent/repos/pi-extensible-workflows/graphify-out/graph.json
graphify path "SOURCE" "TARGET" --graph /root/.local/share/graphify-families/pi-agent/repos/pi-extensible-workflows/graphify-out/graph.json
graphify explain "NODE" --graph /root/.local/share/graphify-families/pi-agent/repos/pi-extensible-workflows/graphify-out/graph.json
graphify affected "NODE" --graph /root/.local/share/graphify-families/pi-agent/repos/pi-extensible-workflows/graphify-out/graph.json
graphify god-nodes --graph /root/.local/share/graphify-families/pi-agent/repos/pi-extensible-workflows/graphify-out/graph.json
graphify tree --graph /root/.local/share/graphify-families/pi-agent/repos/pi-extensible-workflows/graphify-out/graph.json
graphify export html --graph /root/.local/share/graphify-families/pi-agent/repos/pi-extensible-workflows/graphify-out/graph.json
```

### `look` replacement

`look` is not available in Graphify **0.9.103**. Use `query`, `explain`,
`path`, `affected` and `tree` as shown above.

## Git hooks

Install or refresh the hooks with:

```sh
graphify hook install
```

The installed Graphify hooks are:

- `post-commit`
- `post-checkout`
- `post-merge`
- `post-rewrite`

There is no Graphify `pre-push` or `post-push` hook. Pushing does not regenerate the graph.

## Regenerate the graph

For the normal incremental code refresh, run:

```sh
graphify update .
```

After a refactor that removes files or nodes, force the update so the graph may shrink:

```sh
graphify update . --force
```

For a complete code-only rebuild, run:

```sh
graphify extract . --code-only --out .
```

If a future tracked graph is explicitly approved, add
`graphify-out/graph.json` with the `graphify` merge driver and ignore
`graphify-out/.graphify_*` and `graphify-out/manifest.json`. Until then, do
not commit the 5.7 MB generated graph to `main`.
