import type { PerformanceItem } from './performanceBrowserModel';

const intents: Readonly<Record<string, string>> = {
  angry: '生气', bye: '告别', check: '查看', cry: '哭泣', denial: '否认', idle: '待机',
  join: '加入', look: '看向', nod: '点头', question: '疑问', sad: '难过', serious: '认真',
  smile: '微笑', surprised: '惊讶', thinking: '思考', wink: '眨眼', wave: '挥手', happy: '开心', shame: '害羞', kandou: '感动',
};
export interface PerformanceSection { id: string; label: string; items: PerformanceItem[] }
/** Use stable name structure, not alphabetical page positions, to browse with an intent. */
export function performanceSections(items: readonly PerformanceItem[]): PerformanceSection[] {
  const groups = new Map<string, PerformanceSection>();
  for (const item of items) {
    const modern = item.name.match(/^(?:mtn_|exp_)([a-z]+)(\d*)_[CLR]_.*$/i);
    const base = item.name.replace(/^(mtn_|exp_)/i, '').match(/^([a-z]+)(?:\d|_|$)/i)?.[1];
    const stem = modern ? modern[1] + modern[2] : base ?? item.name.split(/[_\-.]/)[0];
    const label = modern && intents[modern[1].toLowerCase()] ? `${intents[modern[1].toLowerCase()]} ${modern[2]}`
      : base && intents[base.toLowerCase()] ? intents[base.toLowerCase()] : stem;
    const group = groups.get(stem) ?? { id: stem, label, items: [] };
    group.items.push(item); groups.set(stem, group);
  }
  return [...groups.values()];
}
export function performanceVariantName(name: string): string {
  const match = name.match(/^mtn_[a-z]+\d*_([CLR])_(.+)$/i);
  if (!match) return name;
  const direction: Record<string, string> = { C: '正面', L: '左侧', R: '右侧' };
  const outfit = match[2].replace('casual_spring', '春季便服').replace('school_summer_hs', '夏季校服')
    .replace('school_winter_hs', '冬季校服').replace('roomwear', '居家服').replace('live', '演出服')
    .replace('glasses', '眼镜').replace('mask', '面具').replaceAll('_', ' ');
  return `${direction[match[1].toUpperCase()]} · ${outfit}`;
}
