---
status: accepted
last_verified: 2026-11-07
implementation_status: implemented
---

# Live2D performance packages and contextual short names

Users can extract the Motion and Expression declarations of a model into a reusable community package, adopt it into a project, and call resources by their original leaf names. This implements the Live2D short-name intent of KSM-0004. It extends ADR-0039's read catalog with an explicit package adoption and runtime preparation boundary. Ordinary discovered external files retain ADR-0039's browse-only behavior.

## Durable contracts

Template manifest v2 embeds `performanceResources: {schemaVersion: 1, entries}`. Each logical entry has a stable `id`, `kind`, original `sourceKey`, leaf `name`, optional role `owner` (explicitly supplied on collection, otherwise taken from the original key prefix), optional `description`, and an ordered `files` list. Files record a package-relative path, Cubism format, parameter IDs, duration for motions, and declared/file fades. SHA-256 content filenames deduplicate physical bytes; entries and descriptions remain separate. A group with several declared files retains their order; ordinary playback selects its first available file, matching the existing index-zero SDK invocation.

Extraction reads model declarations, including WMDL constituents, without changing source model files. Missing and invalid files produce diagnostics and are skipped; usable entries remain exportable. Names preserve their spelling, including whitespace. Short names remove only the directory prefix. There is no alias table or name rewriting.

`template/performance-packages.json` is an independent schema-v1 artifact containing ordered adopted package IDs/versions/manifest references and `modelOwners`, keyed by stable model reference. An owner such as `mygo/anon` belongs to the model reference, independently of scene character IDs. Adoption validates package containment and actual resource metadata, copies resources into an immutable generation under `template/performance-packages/<id>/`, and atomically changes the project configuration. A failed copy leaves the prior adopted version active. Adopted project files carry the complete playback dependency, so removing the source library leaves the project playable.

Both artifacts preserve admitted extension fields when saving known fields and reject unknown versions/discriminators. Scene v5 retains its existing resource Motion and Expression string representation. The new opt-in project artifact owns package lookup semantics; the pure statement compiler still has no filesystem or package-order dependencies. Projects without the new artifact keep the existing preparation path. There is no scene epoch migration or automatic rewrite of existing SDK keys.

## Resolution

1. An exact native SDK key wins, preserving existing long-key scenes.
2. For an unqualified short name, native declarations precede adopted packages. Within a source, the configured model owner precedes public entries.
3. Packages resolve in project order. A collision at the winning priority is an ambiguity error; it does not fall through to another owner or a later package.
4. Borrowing another owner's entry requires `owner:name`. A leaf owner (`soyo`) is admitted when unique; a complete prefix (`mygo/soyo`) disambiguates owner collisions. `package@owner:name` selects a package explicitly; `package@name` keeps the configured owner/public preference within that package.
5. Automatic borrowing from unrelated owners is excluded. The package format must match the target's concrete runtime family. Cubism 2 and Cubism 3+ retain their native formats; no conversion is performed.

For example, an adopted entry with `sourceKey: "mygo/anon/mtn_angry01_C_live_01"` is called as `mtn_angry01_C_live_01` on a model bound to `mygo/anon`. `soyo:mtn_angry01_C_live_01` explicitly borrows Soyo's entry. `shared@mygo/soyo:mtn_angry01_C_live_01` also fixes the package namespace.

Saved short names remain dynamic. Changing package order, model owner, or the locally installed version changes their next resolution. Only adopted package IDs participate in automatic updates; the highest newer installed semantic version replaces the project copy. Installing an unrelated package does not adopt it. Opening a shared project on a machine with a newer installed version of an adopted ID therefore updates the project's package copy and changes affected short-name calls. Exact original SDK keys continue to resolve natively.

## Runtime and catalog boundary

Each scene preparation holds one package read session for duration materialization and runtime resource resolution. Source and compiled keys retain their authored form; only prepared runtime actions receive exact native keys or generation-qualified external keys. External keys include logical entry identity so entries sharing physical bytes retain their own metadata. External registrations are explicit prepared-scene dependencies. Generation-qualified keys also invalidate Seek snapshots and sampled-motion caches when a package version changes.

Stage preserves the original model reference alongside its runtime URL through playback and seek loading. Prepared motion selections map authored keys to the registered keys from the same package generation at the sampling boundary. Custom-motion derivation sources use optional, lazy sampling registrations; an unavailable derivation source prevents regeneration without making the saved custom motion unplayable.

Stage loading and Bake register prepared resources through `Live2DModelResources` and the existing runtime registry. WMDL registrations target its main concrete model only. Registrations are removed on resource replacement, pool return and disposal; preparation is serialized per model instance. The Cubism 2 adapter owns dynamic SDK definitions and lazy Expression managers. The Cubism 3+ adapter owns external native objects and sampler source lookup. Original model settings remain unchanged.

Some missing parameters are accepted and listed in `PerformanceCompatibility`. A resource with no executable target parameter is rejected even when partial registration is allowed. `Live2DManager.getPerformanceReports()` and `BakeEngine.getPerformanceReports()` expose runtime reports. Motion file sounds remain owned by the application's existing audio system.

The shared non-playing catalog projects native short names and package capabilities without sampling every resource. A logical entry's single description supplies human readers, AI enhancement and Agent queries. Position-aware write gates use that catalog, package state and manifests participate in revisions, and browse queries preserve model identity. The catalog reports available definitions; loaded-runtime compatibility remains the registry's responsibility.

Settings → **Live2D动作资源** is one bounded workbench. A source selector distinguishes adopted packages from project models (including indexed project models outside the current scene). The left pane retains a virtualized, keyboard-accessible resource list with name/description search, role grouping and an undescribed-only filter. The right pane provides the shared [preview viewport](../../src/ui/live2d/Live2DPreviewViewport.tsx) and description editing. Package browsing enumerates manifest entries directly, preserving entry identity and the selected file even when a model has a competing native name, the package is lower priority, or there is no preview model. Model choice affects package playback only. User-facing detail keeps source, role, explanation and expandable paths; runtime family, call syntax, parameter IDs and fade metadata are omitted.

Model resources can be collected individually or together as a package. Bulk collection includes both motions and expressions matching the current role, search and description filters, independently of the resource type being browsed; the collection form shows each kind's count. Collection assigns a supplied role or preserves the original model's role groups, and writes a new reusable package with an internally generated ID; users can choose a destination directory. The service's optional `owner` and `resources` creation inputs assign the supplied role while retaining original names and source keys, reject stale selections and same-role name collisions before writing, and reject a selected collection with no readable files. Existing descriptions accompany collected entries. The original model is unchanged. Partial file skips are reported in the workbench.

Package entries can be reassigned individually from their detail pane or together using the resource list's multiple selection mode (click to toggle, arrow keys to navigate, Space to toggle the active entry). The role assignment form accepts a role name or clears ownership to make entries public. `writeOwners` validates entry identities, role syntax and resulting same-kind/same-role/name collisions before atomically updating the adopted manifest. It shares the description write queue, preserves source keys, file identities and extension fields, and leaves installed packages unchanged; project ZIP exports include the assignments. Catalog capabilities carry the assigned owner separately from the original source prefix.

Inspector grouping first matches the character's display name uniquely to a complete package role or its leaf, ahead of model-owner bindings and model-path/character-ID hints. Opening the picker immediately displays that role's package resources; native resources are placed in a separate model group rather than mixed into the initial package list. This preference is evaluated separately for motions and expressions: a kind with no matching package entries retains its native-resource fallback. If the display name has no unique role match, existing model-owner and path/ID hints provide the fallback. Other roles and model resources remain available by switching groups. Display-name matching changes presentation only: selections retain the catalog's resolvable short or qualified key, so a selected package entry remains distinct from a native resource with the same leaf name. Existing native-key playback precedence is unchanged.

[Description editing](../../src/services/live2d/PerformanceDescriptionEditing.ts) serializes writes through existing services. Namespace, kind and original source key locate package entries for `writeDescriptions`; native entries and independent files use exact project-scoped annotations. Blur, selection changes and Enter save automatically; Enter also selects the next filtered resource, Shift+Enter inserts a newline, and Escape restores the saved text. Clearing a project annotation removes that override and reveals the template explanation as a placeholder with provenance. Annotation saves carry the original template ID and source document for stale detection. Pending edits flush on unmount; only failed saves mark settings dirty. Browsing and preview remain available without a project, while authoring and package operations explain their project requirement. Unregistered local models remain browsable and extractable; persistent annotations and ownership require a project-relative or registered mount reference.

Package management opens in the existing detail pane, keeping the resource list available without adding page height or separate tabs. Management owns project priority, installed-package adoption, direct folder picking, ZIP export and model default-role selection. Resource/update issues and incompatible playback produce one-time notifications in author language, deduplicated per project for the application session, including across settings remounts. Compatible playback produces no notification. The refresh action retries resource reads and package updates; raw runtime diagnostics and parameter identifiers stay out of this surface. Advanced multi-document annotation authoring, user-library scope, unresolved drafts, bulk selection and annotation export remain beside the legacy AI performance template editor in Settings → **项目模板** (ADR-0040). Inspector selectors still apply adopted short names and keep discovered independent files preview-only. The existing template ZIP import remains the archive installation path; this adds no CLI.

## Service use

The bootstrap exposes `services.performancePackages`, implemented by [PerformancePackageService](../../src/services/live2d/PerformancePackageService.ts). A backend caller uses:

```ts
const created = await packages.createFromModel({
  model: '@mount/live2d/mygo/anon/model.model3.json',
  destination: '/library/templates/shared',
  id: 'shared', name: 'Shared performances', version: '1.0.0',
  descriptions: { 'mygo/anon/wave': '挥手打招呼' },
});
await packages.adopt('/library/templates/shared');
await packages.bindModelOwner('figure/anon/model.model3.json', 'mygo/anon');
const selected = await packages.resolve('figure/anon/model.model3.json', 'motion', 'wave');
```

`created.diagnostics` identifies skipped files. `writeDescriptions(packageId, {[entryId]: text})` changes an adopted logical entry's description. `writeOwners(packageId, {[entryId]: roleOrNull})` atomically reassigns selected entries; `null` makes an entry public. `setPackageOrder(ids)` supplies every adopted ID once. `refreshInstalledPackages()` applies newer installed versions and triggers scene preparation. `createReadSession()`/`listForModel()` support bounded catalog consumers. `exportArchive(packageRoot, async bytes => writer.write(bytes))` streams a standard ZIP to a host writer; the existing template ZIP inspector/installer imports it, and `adopt(installedPackageRoot)` copies it into the project. No model file, installed SDK or proprietary asset is bundled in this change.

## Implementation and validation

- [Versioned package parser](../../src/services/live2d/PerformancePackage.ts), [streaming ZIP writer](../../src/services/live2d/PerformancePackageArchive.ts), [scene preparation](../../src/services/live2d/PerformancePackagePreparation.ts), [shared catalog](../../src/services/live2d/Live2DPerformanceCatalog.ts).
- [Package integration tests](../../src/__tests__/PerformancePackages.integration.test.ts) cover extraction, byte deduplication, ZIP import, project portability, duration/prepared-source separation, reopening, priority, upgrades, explicit owners and metadata rejection. Set `AEON_PERFORMANCE_PACKAGE_LARGE_TEST=1` with `AEON_CUBISM_TEST_MODEL` to exercise a local model containing at least 7000 motions.
- [Ownership tests](../../src/__tests__/Live2DModelResources.test.ts) cover Stage/Bake WMDL main-only binding, partial compatibility and pool cleanup. [Registry tests](../../src/__tests__/Live2DPerformanceRegistry.test.ts) cover zero executable parameters and rejected registration cleanup.
- [Modern real-Core tests](../../src/__tests__/CubismPixiRealRuntime.test.ts) and [Cubism 2 real-SDK tests](../../src/__tests__/Cubism2ExternalPerformances.test.ts) exercise native registration/playback/sampling when their local fixtures are installed.
