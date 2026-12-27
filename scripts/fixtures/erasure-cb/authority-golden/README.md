# Authority golden files

Exact bytes of the date file (`*.authority.golden`), its receipt and its candidate list. Synthetic people and keys only.

- `collector`: what the collector writes for `erase@example.invalid` with the key from `erasure-cb-authority.test.ts`. One deletion that names the address, and one that names none.
- `empty` and `populated`: what `completed-authority.ts` writes for `handoff(0)` and `handoff(3)` in the transport tests. `populated` also has one deletion without an address.

Node wrote them on the commit that introduced policy `completed-deletion-start-v5`. The Ruby reader has its own check of every rule and its own serializer. The transport tests run it on these files, and both must give the same bytes. `provenance.json` has each file's SHA-256.

The tests never write these files. If one stops matching, the format changed: find out why before you replace it. The `.golden` extension keeps formatters away.

`../authority-v2.json` is a file from before this policy. It must be refused.
