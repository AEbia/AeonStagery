# KSM Architecture Decision Index

| ADR | Status | Decision |
|---|---|---|
| [KSM-0001](./ksm-0001-unified-template-system.md) | accepted | Versioned template packages and semantic preset payloads |
| [KSM-0003](./ksm-0003-semantic-scene-statements.md) | accepted | Semantic scene source, one-way compilation, source-backed timeline authoring, structured lighting target references and resource Motion duration materialization |
| [KSM-0004](./ksm-0004-contextual-short-resource-names.md) | historical, outdated draft | Original short-resource intent; implementation/version claims are stale. Current short names and reusable package contract: [ADR-0041](../adr/0041-live2d-performance-packages.md). Shared catalog: [ADR-0039](../adr/0039-live2d-performance-catalog.md). |
| [KSM-0005](./ksm-0005-live2d-performance-resources-and-parameter-curves.md) | historical, outdated draft | Original external-performance/parameter-track intent; current Custom Motion contract: ADR-0029. Non-playback catalog contract: [ADR-0039](../adr/0039-live2d-performance-catalog.md) (accepted, implemented). |

`TODO.md` records intentionally deferred work. Historical scene/template conversion belongs to explicit scripts under `scripts/migrations`; ordinary product loaders only accept current versioned contracts.

## Notes And Archived Drafts

- [KSM-0002 Template UI Entry Points Draft](./ksm-0002-template-ui-entry-points-draft.md): archived first-pass product direction. Current implemented contract lives in `docs/en/template-system.md`, `docs/cn/template-system.md`, and KSM-0001.
- [Timeline Lifecycle Pairing Notes](./timeline-lifecycle-pairing-notes.md): current lightweight lifecycle start/end pairing notes related to KSM-0003. This file is intentionally not numbered as an ADR.
- [Timeline State-Span UX Notes](./timeline-state-span-ux-notes.md): obsolete historical State Span UX notes superseded by the lifecycle pairing notes. This file is intentionally not numbered as an ADR.
