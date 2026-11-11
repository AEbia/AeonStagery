---
status: accepted
last_verified: 2026-11-11
implementation_status: implemented
---

# Exact performance annotation artifact

ADR-0039's exact resource explanations use a new `performanceAnnotations` artifact, independently versioned with `schemaVersion: 1`. It is embedded in template manifest v2 as an array of documents. It does not extend the legacy `performanceProfiles` v1 parser or change the scene epoch. A project annotation document lives in a project-scoped template package under `template/`; a distributable annotation-only package uses the same contract. No asset index or resource file is required.

A document contains `id`, `name`, and `annotations`. Each annotation owns a stable `id`, resource `kind` (`motion` or `expression`), exact `resource`, a `description`, and optional explicit `resourceNamespace`. A model resource uses `{kind: 'modelEntry', model, key}`. An external resource uses `{kind: 'externalFile', file}` with its exact stable reference. Missing and failed resources remain unresolved drafts; installation reattaches only the exact identity. External files retain discovery status and `applicationStatus: 'unsupported'`; annotations never register them or extend the scene encoding. Model references use project-relative or existing `@mount` references; raw SDK keys are preserved. Template installation paths, generated catalog IDs and content hashes are not persistent identities. Annotation provenance separately records the package namespace; it is never inferred as the resource namespace.

The artifact compatibility adapter follows ADR-0031: epoch 1 admits and preserves unknown fields at document, annotation and recognized resource levels, but rejects unknown versions and discriminator values. The compatible session retains its source and reconciles typed edits by annotation ID. Removing an annotation removes its owned unknown data; replacing a resource family discards the old family's unknown subtree. No earlier exact-annotation epoch exists, so no migration is required. Legacy profiles remain an independent adapter and are never silently rewritten.

Exact annotations bind only after resource identity resolution. Project scope wins over template scope; differing descriptions within the winning scope produce a conflict diagnostic and no effective description. Identical descriptions can retain multiple provenance records. Exact explanations supersede legacy descriptions on that resource. Missing resources retain annotations and diagnostics; they never manufacture capabilities. Annotation content and resolution state participate in catalog revision.

Profile-only package import, export and adoption preserve this embedded artifact even with no assets. Resource adoption and reference migration continue through existing resource materialization, rather than rebinding by basename or copying annotation namespace into resource identity.


## Implementation alignment

The [artifact adapter and compatible session](../../src/services/live2d/PerformanceAnnotations.ts) own admission, typed projection and unknown-field reconciliation. The [template manifest parser](../../src/services/template-package/TemplatePackageManifest.ts) retains the embedded compatibility source, and the [existing authoring service](../../src/services/template-package/TemplatePerformanceProfileAuthoring.ts) owns atomic saves and annotation-only export. Existing-project documents save under the canonical `template/` root and are rediscovered through normal template discovery. A refreshed source that changed while an editor draft was open is rejected before saving.

The old combined annotation and AI-profile editors, project-character binding UI and automatic in-place description editing are retired by ADR-0041's package authoring workspace. Existing annotation documents and authoring service APIs remain supported for reading, saving, export and compatibility. New package descriptions live on their package entries and are explicitly saved with the package. The [provider adapter](../../src/services/template-package/TemplatePerformanceProfileProvider.ts) admits enabled template annotations and explicit project annotations; the [catalog](../../src/services/live2d/Live2DPerformanceCatalog.ts) applies precedence, preserves source namespaces, reports conflicts and unresolved drafts, and keeps external files out of writable model resources.

[Authoring integration checks](../../src/__tests__/PerformanceAnnotations.integration.test.ts) verify service/save/rediscovery, actual project discovery, source preservation, precedence/conflicts, stale-source rejection, exact recovery after resource installation and scene-write rejection. [ZIP import/adoption checks](../../src/__tests__/TemplatePackageImport.test.ts) install an annotation-only archive whose described model and external file are absent from the archive, preserve its unknown fields and attach explanations after adoption. The importer excludes exact annotations from bundled asset-file validation because these references describe resources owned elsewhere.
