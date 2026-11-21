## Architectural Invariants

- **1 Feature / 1 Fix = 1 Autonomous File (`src/features/*.ts`)**: One vertical file per capability/syntax/CLI option exporting only `feature` (active schema, invertible `syntaxCodec`, lazy `Layer.unwrap` port, logic), auto-discovered via `/* @__PURE__ */` `virtual:ahead-features`.
  - ❌ Never import feature files by name anywhere (incl. tests).
  - 🤔 Add 1 feature → 1 file touched, unused features tree-shaken.
- **Domain-Blind Microkernel (`src/kernel/`)**: Portable AHEAD synthesizer (with design-rule checks), comonadic `Annotated` lifters, ambient fiber frame (`Context.Reference`), and trait-partitioned scheduler (`parallel`/`sequential`). Imports only `effect`.
  - ❌ No domain tokens, wrapper tags, or monolithic OS driver interfaces.
  - 🤔 Moves to an unrelated non-text project without edits.
- **Dual-Space Values, Zero Boilerplate**: Use declarative grammar tables, product combinators, inferred `{ make }` ports, `typeof`, and `export * as`. Because `isolatedDeclarations` rejects call expressions in exported `extends`, keep `Schema.Class`, `Schema.TaggedError`, and `Context.Service` module-private and expose cross-module contracts as `Data.Class` carriers.
  - ❌ No type duplications, `any`, `import type`, `export type`, or `export interface` under `verbatimModuleSyntax` + `isolatedDeclarations`.
- **Library-First & Bleeding-Edge Only**: Call stack libraries directly (`<= 5` LoC, e.g. Standard Schema CLI, `md4x/standalone`) and bundle zero-dep (`deps.alwaysBundle`). Every schema and dependency must drive runtime execution.
  - ❌ No dead/ornamental schemas or redundant wrappers.
  - 🤔 `pnpm update -r` → no changes.
- **Syntax-Agnostic Law Testing (`tests/`)**: Universal PBT + metamorphic law runner introspecting each discovered feature's reversible command AST `syntaxCodec` (round-trip isomorphism) and testing irreversible interpreters via metamorphic laws (plus kernel & architecture tests).
  - ❌ No hardcoded domain sigils in tests.
  - 🤔 Change comment regex only in its feature file → tests stay green.

## Code Map & Toolchain

- `src/program/` — text-expansion program family (carriers, grammar, slot base, reify → lower → render engine, synthesis, shared run service).
- `build/discovery.ts` — compile-time discovery shared by `tsdown`, `vitest`, and dev loader.
- TS 7.0 caps compiler target at `es2025` (`es2026` in 7.1); bundle targets `node26`.
- Verify with `pnpm check`.

## Technical Debt & Backlog

- **Mode / Raw Presenter**: `mode` setting and `raw` presenter live in `src/program/run.ts` instead of `src/features/`.
- **Slot `R` Channel**: `file`, `glob`, `shell`, `fuzzy`, `hud`, `uri` shadow `layers` via local `Effect.provide(XPort.layer)` because slots lack a generic `R` provided by `shared(program)`.
- **Tentative Scope Isolation**: `scope.ts` falls back to `frame.root` on lookup failure (e.g. `@+node_modules/...`); should resolve scope-only.
- **npm Scope False Positives**: Scoped packages (`@effect/vitest`) in recursive Markdown match the file pattern and emit depth-1 diagnostics.

## EffectTS docs

@node_modules/effect/AGENTS.md

## State on the start of the session:

!`git status`
!`git log -n 5 --oneline`
!`git ls-files`