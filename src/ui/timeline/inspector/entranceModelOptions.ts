// Character entrance model picker options.
import type { TimelineScene } from '../semanticTimelineTypes';

export function buildCharacterEntranceModelOptions(
  character: NonNullable<TimelineScene['meta']['characters']>[number],
): Array<{
  value: string;
  label: string;
  title?: string;
  disabled?: boolean;
}> {
  const mainModel = character.model?.trim() || '';
  const options: Array<{
    value: string;
    label: string;
    title?: string;
    disabled?: boolean;
  }> = mainModel ? [{
    value: mainModel,
    label: '主模型',
    title: `主模型: ${mainModel}`,
  }] : [];
  const seenModels = new Set<string>(mainModel ? [mainModel] : []);

  for (const [index, variant] of (character.variants ?? []).entries()) {
    const model = variant.model.trim();
    if (!model || seenModels.has(model)) continue;
    seenModels.add(model);
    options.push({
      value: model,
      label: variant.name || `副模型 ${index + 1}`,
      title: `${variant.name || `副模型 ${index + 1}`}: ${model}`,
    });
  }

  return options;
}
