# Relay: notes for agents

- Run `bun run check` (typecheck + tests) before committing. Tests need local Postgres (see README, Development).
- Use the vocabulary in GLOSSARY.md (Endpoint, Generation, Attempt, Hold…) in code, tests and docs.
- Read docs/adr before changing money, billing, routing or the API contract.
- Packages live in `src/packages/<name>/`. Import a package only through its root files (`index.ts`); `lib/` is private to it.
- Money is `bigint` nano-USD everywhere; never use floats for amounts (ADR 0001).
- Tests go through public seams: the gateway/control HTTP interfaces (with `tests/helpers/fake-upstream.ts`) or a package's entry point. Expected values are hand-computed literals.
