# Documentation Index

AeonStagery 文档按“当前上下文、架构决策、能力参考、模板契约”分层。需要快速理解项目时，从根目录的 [`CONTEXT.md`](../CONTEXT.md) 开始。

## Current context

- [Context index](../CONTEXT.md)
- `CONTEXT.md` is intentionally an index. It routes each topic to its canonical KSM / ADR and implementation entry instead of maintaining a second glossary.

## Architecture decisions

- [ADR freshness index](adr-status.md)
- [Accepted ADRs](adr/)
- [KSM decision index](ksm-adr/README.md)
- [KSM deferred work](ksm-adr/TODO.md)
- [Live2D performance catalog](adr/0039-live2d-performance-catalog.md) — accepted non-playback catalog shared by Inspector, AI, Agent, and diagnostics; exact annotations use [ADR-0040](adr/0040-performance-annotation-artifact.md). KSM-0004/0005 remain historical drafts.

## Reference

- [Engine capability reference](CAPABILITY.md)
- [UI navigation and interaction architecture guide](ui-navigation.md)
- [Custom Motion authoring and implementation reference](custom-motion-authoring.md)
- [Template system overview](template-system.md)
- [English template guide](en/template-system.md)
- [中文模板指南](cn/template-system.md)

`CAPABILITY.md` and the template guides are reference material, not substitutes for current source/architecture decisions. If they conflict with an accepted KSM / ADR, follow the decision index and update the reference page when the conflict is confirmed.
