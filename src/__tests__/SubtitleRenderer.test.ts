/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as PIXI from 'pixi.js';
import gsap from 'gsap';
import SubtitleRenderer from '../engine/SubtitleRenderer';
import type { DialogueConfig } from '../engine/DialogueTemplates';
import { DialogueCoordinator } from '../engine/coordinators/DialogueCoordinator';
import { sceneStatementDefinitionRegistry } from '../services/semantic-scene/SceneStatementDefinitionRegistry';
import { SEMANTIC_BUILTIN_TEMPLATE_PACKAGE } from '../services/template-package/BuiltinTemplatePackage';
import { setStageDimensions } from '../engine/StageDimensions';

const stageState = vi.hoisted(() => ({
  subtitleLayer: null as any,
  executeHook: vi.fn(),
  getSetting: vi.fn(),
}));

vi.mock('../engine/StageManager', () => ({
  stageManager: {
    getLayer: vi.fn((name: string) => {
      if (name !== 'subtitle') throw new Error(`Unexpected layer ${name}`);
      return stageState.subtitleLayer;
    }),
  },
}));

vi.mock('../api/hooks', () => ({
  hookSystem: {
    execute: stageState.executeHook,
  },
}));

vi.mock('../ui/SettingsStore', () => ({
  settingsManager: {
    get: stageState.getSetting,
  },
}));

function useRealTextMetrics() {
  vi.mocked(PIXI.CanvasTextMetrics.measureText).mockRestore();
  const context = {
    font: '',
    measureText(text: string) {
      const size = Number(this.font.match(/([\d.]+)px/)?.[1] ?? 48);
      return { width: Array.from(text.replace(/\u200B/g, '')).length * size, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 0 };
    },
  };
  vi.spyOn(PIXI.CanvasTextMetrics, '_canvas', 'get').mockReturnValue({ getContext: () => context } as any);
  vi.spyOn(PIXI.CanvasTextMetrics, '_context', 'get').mockReturnValue(context as any);
  vi.spyOn(PIXI.CanvasTextMetrics, 'experimentalLetterSpacingSupported', 'get').mockReturnValue(false);
  vi.spyOn(PIXI.CanvasTextMetrics, 'measureFont').mockReturnValue({ ascent: 40, descent: 8, fontSize: 48 });
}

describe('SubtitleRenderer', () => {
  beforeEach(() => {
    stageState.subtitleLayer = new PIXI.Container();
    stageState.executeHook.mockClear();
    stageState.getSetting.mockImplementation((key: string) => {
      if (key === 'dialogueTextSpeed') return 0.01;
      return '';
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((type: any) => {
      if (type !== '2d') return null;
      const context = new Proxy({
        canvas: document.createElement('canvas'),
        fillStyle: '',
        font: '',
        measureText: vi.fn(() => ({ width: 100 })),
      } as Record<string, any>, {
        get(target, prop) {
          if (prop in target) return target[prop as string];
          return vi.fn();
        },
        set(target, prop, value) {
          target[prop as string] = value;
          return true;
        },
      });
      return context as any;
    });
    vi.spyOn(PIXI.CanvasTextMetrics, 'measureText').mockReturnValue({
      lines: ['Hello'],
      lineWidths: [100],
      lineHeight: 60,
      maxLineWidth: 100,
      width: 100,
      height: 60,
      fontProperties: {
        ascent: 40,
        descent: 20,
        fontSize: 60,
      },
    } as any);
  });

  afterEach(() => {
    setStageDimensions();
    gsap.globalTimeline.clear();
    vi.restoreAllMocks();
    stageState.subtitleLayer.destroy({ children: true });
    stageState.subtitleLayer = null;
  });

  it('reflows an image dialogue for portrait while keeping the authored template unchanged', () => {
    setStageDimensions({ width: 1080, height: 1920, fps: 30 });
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    const renderer = new SubtitleRenderer();
    const config = {
      _id: 'portrait', speaker: '', text: 'Hello', style: 'instant' as const, duration: 2,
      presentation: {
        renderer: 'image-dialogue-v1' as const,
        textbox: { image: 'textbox.svg', x: 120, y: 792, width: 1680, height: 248 },
        text: { x: 198, y: 820, maxWidth: 1520, fontSize: 48, lineHeight: 68 },
      },
    };
    renderer.showDialogue(config).pause();
    renderer.ensureDialogueOnStage(config, 1);
    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const panel = container.children[0];
    const text = container.children.find((child): child is PIXI.Text => child instanceof PIXI.Text)!;
    expect(panel.x).toBe(67.5);
    expect(panel.width).toBe(945);
    expect(panel.y).toBe(1632);
    expect(text.y).toBe(1660);
    expect(text.style.wordWrapWidth).toBeLessThan(1080);
    expect(config.presentation.textbox).toEqual({ image: 'textbox.svg', x: 120, y: 792, width: 1680, height: 248 });
    renderer.ensureDialogueOnStage(config, 1.5);
    expect(text.y).toBe(1660);
  });

  it.each(['glass', 'minimal', 'classic', 'pink-nameplate', 'immersive-subtitle', 'blue-line-subtitle'])('retains hidden state across dialogue playback, seek and replacement for %s', (styleId) => {
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    const preset = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.dialogueStyles!.find((style) => style.id === styleId)!;
    const config = {
      _id: 'hidden-dialogue', text: 'Hello', speaker: 'Hero', style: 'typewriter' as const, duration: 4,
      template: styleId,
      presentation: preset.renderer === 'image-dialogue-v1'
        ? sceneStatementDefinitionRegistry.get('dialogue').parseParams({
          text: 'Hello', durationSeconds: 4,
          presentation: { ...preset.params, renderer: 'image-dialogue-v1', styleId },
        }, 'visibility-test').presentation : undefined,
    };
    const renderer = new SubtitleRenderer();
    const unrelated = new PIXI.Container();
    stageState.subtitleLayer.addChild(unrelated);
    renderer.setDialogueVisibility(false);
    const timeline = renderer.showDialogue(config).pause();
    timeline.seek(0.1, false);
    renderer.ensureDialogueOnStage(config, 1);
    const container = stageState.subtitleLayer.children[1] as PIXI.Container;
    expect(container.visible).toBe(false);
    expect(unrelated.visible).toBe(true);
    renderer.ensureDialogueOnStage(config, 2);
    expect(container.visible).toBe(false);
    renderer.setDialogueVisibility(true);
    expect(container.visible).toBe(true);
    expect(renderer.getCurrentTimeline()).toBe(timeline);
    expect(timeline.time()).toBe(2);

    renderer.setDialogueVisibility(false);
    const next = { ...config, _id: 'next-dialogue', text: 'Next line' };
    renderer.showDialogue(next).pause();
    renderer.ensureDialogueOnStage(next, 1);
    expect(stageState.subtitleLayer.children[1].visible).toBe(false);
    renderer.ensureDialogueOnStage(config, 1);
    expect(container.visible).toBe(false);
  });

  it('resets visibility when clearing the scene', () => {
    const renderer = new SubtitleRenderer();
    renderer.setDialogueVisibility(false);
    renderer.clear();
    const config = { _id: 'new-scene', text: 'Visible', speaker: '', style: 'instant' as const, duration: 3 };
    renderer.showDialogue(config).pause();
    renderer.ensureDialogueOnStage(config, 1);
    expect(stageState.subtitleLayer.children[0].visible).toBe(true);
  });

  it.each(['glass', 'pink-nameplate'])('preserves fade opacity across timeline updates and cached dialogue replacement for %s', (styleId) => {
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    const preset = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.dialogueStyles!.find((style) => style.id === styleId)!;
    const config = {
      _id: 'fading-dialogue', text: 'Hello', speaker: 'Hero', style: 'typewriter' as const, duration: 4,
      template: styleId,
      presentation: preset.renderer === 'image-dialogue-v1'
        ? sceneStatementDefinitionRegistry.get('dialogue').parseParams({
          text: 'Hello', durationSeconds: 4,
          presentation: { ...preset.params, renderer: 'image-dialogue-v1', styleId },
        }, 'fade-test').presentation : undefined,
    };
    const renderer = new SubtitleRenderer();
    const unrelated = new PIXI.Container();
    stageState.subtitleLayer.addChild(unrelated);
    const timeline = renderer.showDialogue(config).pause();
    renderer.ensureDialogueOnStage(config, 1);
    const container = stageState.subtitleLayer.children[1] as PIXI.Container;
    renderer.setDialogueVisibility(false, 0.5);
    expect(container.visible).toBe(true);
    expect(container.alpha).toBeCloseTo(0.5);
    timeline.seek(2, false);
    renderer.forceUpdate();
    expect(container.alpha).toBeCloseTo(0.5);
    expect(unrelated.alpha).toBe(1);
    const next = { ...config, _id: 'next-fading-dialogue', text: 'Next line' };
    renderer.showDialogue(next).pause();
    renderer.ensureDialogueOnStage(next, 1);
    expect(stageState.subtitleLayer.children[1].alpha).toBeCloseTo(0.5);
    renderer.setDialogueVisibility(false, 0);
    expect(stageState.subtitleLayer.children[1].visible).toBe(false);
    renderer.setDialogueVisibility(true, 0.25);
    renderer.ensureDialogueOnStage(config, 1);
    expect(container.visible).toBe(true);
    expect(container.alpha).toBeCloseTo(0.25);
    renderer.ensureDialogueOnStage(config, 0.1);
    expect(container.alpha).toBeGreaterThan(0);
    expect(container.alpha).toBeLessThan(0.25);
  });

  it.each(['pink-nameplate', 'immersive-subtitle', 'blue-line-subtitle', 'glass', 'minimal', 'classic'])('wraps long Chinese text using real Pixi metrics for %s', (styleId) => {
    useRealTextMetrics();
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    const preset = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.dialogueStyles!.find((style) => style.id === styleId)!;
    const content = '这是一段需要在舞台文本框内自动换行的中文对白'.repeat(3);
    const image = preset.renderer === 'image-dialogue-v1';
    const config = { _id: `real-wrap-${styleId}`, speaker: '', text: content, style: 'typewriter' as const, duration: 4, template: styleId,
      presentation: image ? { ...preset.params, renderer: 'image-dialogue-v1', styleId } as any : undefined };
    const renderer = new SubtitleRenderer();
    renderer.showDialogue(config).pause();
    renderer.ensureDialogueOnStage(config, 3);
    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const lines = container.children.filter((child) => child instanceof PIXI.Text) as PIXI.Text[];
    const usesFixedLineReveal = image || styleId === 'minimal';
    if (image) expect(lines.length).toBeGreaterThan(1);
    if (styleId === 'minimal') expect(lines.length).toBeGreaterThan(1);
    expect(lines.map((line) => line.text.replace(/\u200B/g, '')).join('')).toBe(content);
    for (const line of lines) {
      const metrics = PIXI.CanvasTextMetrics.measureText(line.text, line.style);
      expect(metrics.maxLineWidth).toBeLessThanOrEqual(line.style.wordWrapWidth);
      if (usesFixedLineReveal) expect(metrics.lines.length).toBe(1);
      else expect(metrics.lines.length).toBeGreaterThan(1);
      expect(line.y + metrics.height).toBeLessThanOrEqual(1080);
    }
  });

  it.each(['glass', 'minimal', 'classic', 'pink-nameplate', 'immersive-subtitle', 'blue-line-subtitle'].flatMap((template) => (
    (['typewriter', 'fadeIn', 'cinematic', 'instant'] as const).flatMap((style) => (
      [' ', '-'].map((separator) => ({ template, style, separator }))
    ))
  )))('fills subtitle lines before wrapping after "$separator" with $template/$style', ({ template, style, separator }) => {
    useRealTextMetrics();
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    const content = `前半句${separator}${'后半句中文对白'.repeat(8)}`;
    const preset = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.dialogueStyles!.find((preset) => preset.id === template)!;
    const renderer = new SubtitleRenderer();
    const config = { speaker: '', text: content, style, template, duration: 4,
      presentation: preset.renderer === 'image-dialogue-v1'
        ? sceneStatementDefinitionRegistry.get('dialogue').parseParams({
          text: content, durationSeconds: 4,
          presentation: { ...preset.params, renderer: 'image-dialogue-v1', styleId: template },
        }, 'subtitle-wrap-test').presentation : undefined };
    renderer.showDialogue(config).pause();
    renderer.ensureDialogueOnStage(config, 3);
    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const texts = container.children.filter((child): child is PIXI.Text => child instanceof PIXI.Text);
    const lines = texts.flatMap((text) => {
      const metrics = PIXI.CanvasTextMetrics.measureText(text.text, text.style);
      expect(metrics.maxLineWidth).toBeLessThanOrEqual(text.style.wordWrapWidth);
      return metrics.lines;
    });
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0].length).toBeGreaterThan(4);
    expect(lines.join('')).toBe(content);
  });

  it.each(['前半句 后半句', '前半句-后半句', '保留  连续空格', '手动换行\r\n第二行-保留 空格'])(
    'preserves short subtitle spacing, hyphens and authored newlines: %j', (content) => {
      useRealTextMetrics();
      const renderer = new SubtitleRenderer();
      const config = { speaker: '', text: content, style: 'instant' as const, template: 'minimal', duration: 4 };
      renderer.showDialogue(config).pause();
      renderer.ensureDialogueOnStage(config, 3);
      const container = stageState.subtitleLayer.children[0] as PIXI.Container;
      const text = container.children.find((child) => child instanceof PIXI.Text) as PIXI.Text;
      expect(PIXI.CanvasTextMetrics.measureText(text.text, text.style).lines).toEqual(content.split('\r\n'));
    });

  it.each([' ', '-'])('fills the remaining line with Chinese even when the next token fits a whole column: %j', (separator) => {
    useRealTextMetrics();
    const prefix = '前半句'.repeat(5);
    const content = `${prefix}${separator}${'后半句'.repeat(7)}`;
    const renderer = new SubtitleRenderer();
    const config = { speaker: '', text: content, style: 'instant' as const, template: 'minimal', duration: 4 };
    renderer.showDialogue(config).pause();
    renderer.ensureDialogueOnStage(config, 3);
    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const text = container.children.find((child) => child instanceof PIXI.Text) as PIXI.Text;
    const metrics = PIXI.CanvasTextMetrics.measureText(text.text, text.style);
    expect(metrics.lines).toHaveLength(2);
    expect(metrics.lines[0].length).toBeGreaterThan(prefix.length + 1);
    expect(metrics.lines.join('')).toBe(content);
    expect(metrics.maxLineWidth).toBeLessThanOrEqual(text.style.wordWrapWidth);
  });

  it('keeps large classic dialogue text within the stage', () => {
    useRealTextMetrics();
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueFontSize' ? 96 : key === 'dialogueTextSpeed' ? 0.01 : '');
    const content = '中文对白需要在大字号下根据经典文本框宽度换行'.repeat(2);
    const config = { _id: 'large-classic-dialogue', speaker: '', text: content, style: 'instant' as const, duration: 4, template: 'classic' };
    const renderer = new SubtitleRenderer();
    renderer.showDialogue(config).pause();
    renderer.ensureDialogueOnStage(config, 1);

    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const dialogueText = container.children.find((child) => child instanceof PIXI.Text) as PIXI.Text;
    const metrics = PIXI.CanvasTextMetrics.measureText(dialogueText.text, dialogueText.style);
    expect(metrics.lines.length).toBeGreaterThan(1);
    expect(dialogueText.y + metrics.height).toBeLessThanOrEqual(1080);
  });

  it.each(['typewriter', 'fadeIn', 'cinematic', 'instant'] as const)('wraps mixed text, explicit newlines and oversized words with %s subtitles', (style) => {
    useRealTextMetrics();
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    const content = `中文和🙂表情${'LongWord'.repeat(10)}\n保留换行`;
    const preset = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.dialogueStyles!.find((preset) => preset.id === 'pink-nameplate')!;
    const config = { _id: `mixed-wrap-${style}`, speaker: '', text: content, style, duration: 4,
      presentation: { ...preset.params, renderer: 'image-dialogue-v1', styleId: preset.id } as any };
    const renderer = new SubtitleRenderer();
    renderer.showDialogue(config).pause();
    renderer.ensureDialogueOnStage(config, 3);
    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const texts = container.children.filter((child) => child instanceof PIXI.Text) as PIXI.Text[];
    const lines = texts.flatMap((text) => {
      const metrics = PIXI.CanvasTextMetrics.measureText(text.text, text.style);
      expect(metrics.maxLineWidth).toBeLessThanOrEqual(text.style.wordWrapWidth);
      return metrics.lines;
    });
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.join('')).toBe(content.replace(/\n/g, ''));
    expect(lines.at(-1)).toBe('保留换行');
  });

  it('reflows active dialogue after a font change while preserving playback and the nameplate position', () => {
    useRealTextMetrics();
    let fontSize = 32;
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueFontSize' ? fontSize : key === 'dialogueTextSpeed' ? 0.01 : key === 'dialogueEntranceAnimation' ? false : '');
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    const content = '调整字号应当更新文本测量并保持对白在舞台内自动换行'.repeat(3);
    const preset = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.dialogueStyles!.find((preset) => preset.id === 'pink-nameplate')!;
    const dialogueId = 'live-font-reflow';
    const config: DialogueConfig = {
      _id: dialogueId, speaker: '角色', text: content, style: 'typewriter', duration: 4,
      presentation: sceneStatementDefinitionRegistry.get('dialogue').parseParams({
        text: content, durationSeconds: 4,
        presentation: { ...preset.params, renderer: 'image-dialogue-v1', styleId: preset.id },
      }, 'font-reflow-test').presentation,
    };
    const authoredTextStyle = config.presentation!.text;
    const updatedFontSize = 72;
    const expectedLineHeight = Math.round(
      authoredTextStyle.lineHeight! * updatedFontSize / authoredTextStyle.fontSize!,
    );
    const dialogueStartTime = 2;
    const renderer = new SubtitleRenderer();
    const original = renderer.showDialogue(config);
    const master = gsap.timeline({ paused: true }).add(original, dialogueStartTime);
    const coordinator = new DialogueCoordinator(renderer, { stop: vi.fn(), setTextMouthAt: vi.fn(), startAudioDrivenLipSync: vi.fn() });
    const coordinatedDialogue = { _id: dialogueId, text: content, startTime: dialogueStartTime };
    const sync = (offset: number) => {
      master.seek(dialogueStartTime + offset, true);
      coordinator.sync(dialogueStartTime + offset, coordinatedDialogue, false, vi.fn(), (path) => path, vi.fn());
    };
    sync(1);
    const before = stageState.subtitleLayer.children[0] as PIXI.Container;
    const firstLines = before.children.filter((child) => child instanceof PIXI.Text && child.style.fontSize === 32);
    expect(firstLines.length).toBeGreaterThan(1);
    fontSize = updatedFontSize;
    renderer.forceUpdate();
    const after = stageState.subtitleLayer.children[0] as PIXI.Container;
    const lines = after.children.filter((child) => child instanceof PIXI.Text && child.style.fontSize === updatedFontSize) as PIXI.Text[];
    expect(lines.length).toBeGreaterThan(firstLines.length);
    expect(lines.map((line) => line.text).join('')).toBe(content);
    expect(lines[0].style.lineHeight).toBe(expectedLineHeight);
    const replacement = renderer.getCurrentTimeline()!;
    expect(replacement).not.toBe(original);
    expect(replacement.parent).toBe(master);
    expect(replacement.startTime()).toBe(2);
    expect(replacement.time()).toBeCloseTo(1);
    const box = after.children[0] as PIXI.Sprite;
    const namebox = after.children[1] as PIXI.Container;
    expect(box.y + box.height).toBeCloseTo(1040);
    expect(namebox.y - box.y).toBe(-78);
    expect(lines[0].y - box.y).toBe(38);
    expect(lines.at(-1)!.y + expectedLineHeight - 1).toBeLessThanOrEqual(1040);
    sync(0.15);
    expect(lines.map((line) => line.text).join('')).toBe(content.slice(0, 15));
    sync(3);
    expect(lines.map((line) => line.text).join('')).toBe(content);
    expect(stageState.subtitleLayer.children).toHaveLength(1);
  });

  it.each([false, true])('keeps configured typewriter speed in a short dialogue (entrance: %s)', (entrance) => {
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueTextSpeed'
      ? 0.1 : key === 'dialogueEntranceAnimation' ? entrance : '');
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    const preset = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.dialogueStyles!.find((style) => style.id === 'pink-nameplate')!;
    const textStart = entrance ? 0.2 : 0;

    for (const image of [false, true]) {
      const renderer = new SubtitleRenderer();
      const config = { _id: `short-${image}`, speaker: '', text: 'Hello', style: 'typewriter' as const,
        duration: textStart + 0.25,
        presentation: image ? { ...preset.params, renderer: 'image-dialogue-v1', styleId: preset.id } as any : undefined };
      const timeline = renderer.showDialogue(config).pause();
      renderer.ensureDialogueOnStage(config, textStart + 0.15);
      const tween = timeline.getChildren().find((child) => 'count' in child.vars || 'charIndex' in child.vars)!;
      const property = image ? 'count' : 'charIndex';
      const reveal = (tween as gsap.core.Tween).targets()[0] as Record<string, number>;
      expect(reveal[property]).toBeCloseTo(1.5);
      renderer.ensureDialogueOnStage(config, config.duration);
      expect(reveal[property]).toBeCloseTo(2.5);
      expect(timeline.duration()).toBeLessThanOrEqual(Math.max(0.45, config.duration + 0.001));
      if (image) {
        const container = stageState.subtitleLayer.children[0] as PIXI.Container;
        const text = container.children.find((child) => child instanceof PIXI.Text) as PIXI.Text;
        expect(text.text).toBe('He');
      }
      renderer.clear();
    }
  });

  it('uses one GPU shadow for the playing prefix and restores the authored shadow when paused', () => {
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueTextSpeed'
      ? 0.1 : key === 'dialogueEntranceAnimation' ? false : '');
    const renderer = new SubtitleRenderer();
    const config = {
      _id: 'shadow', text: 'Hello', speaker: '', style: 'typewriter' as const, duration: 2,
      presentation: {
        renderer: 'image-dialogue-v1' as const,
        textbox: { image: 'textbox.svg', x: 120, y: 792, width: 1680, height: 248 },
        text: { x: 198, y: 820, maxWidth: 1520, fontSize: 48, lineHeight: 68,
          dropShadow: true, dropShadowBlur: 15, dropShadowDistance: 4, strokeWidth: 8 },
      },
    };
    renderer.showDialogue(config).pause();
    renderer.ensureDialogueOnStage(config, 0.25);
    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const line = container.children.find((child): child is PIXI.Text => child instanceof PIXI.Text)!;
    const authored = line.style;
    expect(authored.dropShadow?.blur).toBe(15);
    renderer.setPlaying(true);
    expect(line.text).toBe('He');
    expect(line.style.dropShadow).toBeFalsy();
    const filter = line.style.filters?.[0];
    expect(filter?.clipToViewport).toBe(false);
    expect(Number.isInteger(filter?.padding)).toBe(true);
    renderer.ensureDialogueOnStage(config, 0.45);
    expect(line.style.filters?.[0]).toBe(filter);
    renderer.setPlaying(false);
    expect(line.style).toBe(authored);
    expect(line.text).toBe('Hell');
    renderer.ensureDialogueOnStage(config, 0.15);
    expect(line.text).toBe('H');
    expect(line.style).toBe(authored);
    renderer.clear();
  });

  it('reveals minimal dialogue with the configured typewriter speed', () => {
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueTextSpeed'
      ? 0.1 : key === 'dialogueEntranceAnimation' ? false : '');
    const content = 'Minimal';
    vi.mocked(PIXI.CanvasTextMetrics.measureText).mockReturnValue({
      lines: [content], lineWidths: [content.length * 48], lineHeight: 67, maxLineWidth: content.length * 48,
      width: content.length * 48, height: 67, fontProperties: { ascent: 40, descent: 8, fontSize: 48 },
    } as any);
    const renderer = new SubtitleRenderer();
    const config = {
      _id: 'minimal-typewriter',
      speaker: '',
      text: content,
      style: 'typewriter' as const,
      template: 'minimal',
      duration: 2,
    };
    const timeline = renderer.showDialogue(config).pause();
    const tween = timeline.getChildren().find((child) => 'count' in child.vars);
    expect(tween).toBeDefined();

    renderer.ensureDialogueOnStage(config, 0.35);

    const reveal = (tween as gsap.core.Tween).targets()[0] as { count: number };
    expect(reveal.count).toBeCloseTo(3.5);
    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const text = container.children.find((child) => child instanceof PIXI.Text) as PIXI.Text;
    expect(text.text).toBe('Min');
    expect(text.mask).toBeFalsy();
    renderer.clear();
  });

  it('rebuilds the active typewriter timeline when dialogue text speed changes', () => {
    let dialogueTextSpeed = 0.01;
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueTextSpeed'
      ? dialogueTextSpeed
      : key === 'dialogueEntranceAnimation' ? false : '');
    const renderer = new SubtitleRenderer();
    const config = { _id: 'live-text-speed', speaker: '', text: 'Hello', style: 'typewriter' as const, duration: 4 };
    const original = renderer.showDialogue(config);
    const master = gsap.timeline({ paused: true }).add(original, 2);
    renderer.ensureDialogueOnStage(config, 0.02);
    expect(original.getChildren().some((child) => Math.abs(child.duration() - 0.05) < 0.001)).toBe(true);

    dialogueTextSpeed = 0.1;
    renderer.forceUpdate();

    const updated = renderer.getCurrentTimeline()!;
    expect(updated).not.toBe(original);
    expect(updated.getChildren().some((child) => Math.abs(child.duration() - 0.5) < 0.001)).toBe(true);
    expect(updated.parent).toBe(master);
    expect(updated.startTime()).toBe(2);
    expect(updated.time()).toBeCloseTo(0.02);
  });

  it.each([
    { styleId: 'pink-nameplate', fontSize: 42, lineHeight: 52 },
    { styleId: 'immersive-subtitle', fontSize: 42, lineHeight: 58 },
    { styleId: 'blue-line-subtitle', fontSize: 32, lineHeight: 48 },
  ].flatMap((preset) => [undefined, 'global', 'template'].map((source) => ({ ...preset, source }))))(
    'renders $styleId with source $source without silently switching legacy uniform sizing',
    ({ styleId, fontSize, lineHeight, source }) => {
      vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
      stageState.getSetting.mockImplementation((key: string) => (
        key === 'dialogueFontSizeSource' ? source : key === 'dialogueFontSize' ? 64 : false
      ));
      const preset = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.dialogueStyles!.find((style) => style.id === styleId)!;
      const config: DialogueConfig = {
        _id: `font-source-${styleId}`, speaker: '', text: 'Hello', style: 'instant', duration: 3,
        presentation: sceneStatementDefinitionRegistry.get('dialogue').parseParams({
          text: 'Hello', durationSeconds: 3,
          presentation: { ...preset.params, renderer: 'image-dialogue-v1', styleId },
        }, 'font-source-test').presentation,
      };
      const renderer = new SubtitleRenderer();
      renderer.showDialogue(config).pause();
      renderer.ensureDialogueOnStage(config, 1);
      const body = (stageState.subtitleLayer.children[0] as PIXI.Container).children
        .find((child): child is PIXI.Text => child instanceof PIXI.Text && child.text === 'Hello')!;
      expect(body.style.fontSize).toBe(source === 'template' ? fontSize : 64);
      expect(body.style.lineHeight).toBe(source === 'template' ? lineHeight : Math.round(lineHeight * 64 / fontSize));
    },
  );

  it('refreshes a paused subtitle when switching font size sources and keeps its timeline position', () => {
    useRealTextMetrics();
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    let fontSizeSource = 'global';
    stageState.getSetting.mockImplementation((key: string) => (
      key === 'dialogueFontSizeSource' ? fontSizeSource : key === 'dialogueFontSize' ? 64 : key === 'dialogueTextSpeed' ? 0.01 : false
    ));
    const preset = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.dialogueStyles!.find((style) => style.id === 'blue-line-subtitle')!;
    const config: DialogueConfig = {
      _id: 'font-source', speaker: '学生A', text: '喂，那是不是水濑的校服？', style: 'instant', duration: 4,
      presentation: sceneStatementDefinitionRegistry.get('dialogue').parseParams({
        text: '喂，那是不是水濑的校服？', durationSeconds: 4,
        presentation: { ...preset.params, renderer: 'image-dialogue-v1', styleId: preset.id },
      }, 'font-source-test').presentation,
    };
    const renderer = new SubtitleRenderer();
    const master = gsap.timeline({ paused: true });
    master.add(renderer.showDialogue(config), 2);
    renderer.ensureDialogueOnStage(config, 1);
    const readBody = () => (stageState.subtitleLayer.children[0] as PIXI.Container).children
      .find((child): child is PIXI.Text => child instanceof PIXI.Text && child.text === config.text)!;
    expect(readBody().style.fontSize).toBe(64);

    fontSizeSource = 'template';
    renderer.forceUpdate();
    expect(readBody().style.fontSize).toBe(32);
    expect(readBody().style.fontWeight).toBe('400');
    expect(readBody().style.fontFamily).toBe('Noto Sans SC, Microsoft YaHei, sans-serif');
    expect(renderer.getCurrentTimeline()?.parent).toBe(master);
    expect(renderer.getCurrentTimeline()?.startTime()).toBe(2);
    expect(renderer.getCurrentTimeline()?.time()).toBeCloseTo(1);

    fontSizeSource = 'global';
    renderer.ensureDialogueOnStage(config, 2);
    expect(readBody().style.fontSize).toBe(64);
    expect(renderer.getCurrentTimeline()?.time()).toBeCloseTo(2);
  });

  it('falls back to uniform sizing for an image template without an authored font size', () => {
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    stageState.getSetting.mockImplementation((key: string) => (
      key === 'dialogueFontSizeSource' ? 'template' : key === 'dialogueFontSize' ? 64 : false
    ));
    const config: DialogueConfig = {
      _id: 'font-source-fallback', speaker: '', text: 'Hello', style: 'instant', duration: 3,
      presentation: {
        renderer: 'image-dialogue-v1', textbox: { image: 'textbox.svg', x: 0, y: 740, width: 1920, height: 340 },
        text: { x: 522, y: 884, maxWidth: 876 },
      },
    };
    const renderer = new SubtitleRenderer();
    renderer.showDialogue(config).pause();
    renderer.ensureDialogueOnStage(config, 1);
    const body = (stageState.subtitleLayer.children[0] as PIXI.Container).children
      .find((child): child is PIXI.Text => child instanceof PIXI.Text && child.text === 'Hello')!;
    expect(body.style.fontSize).toBe(64);
  });

  it.each(['glass', 'minimal', 'classic', 'pink-nameplate', 'immersive-subtitle', 'blue-line-subtitle'])('keeps the speaker font unchanged when adjusting dialogue font size for %s', (styleId) => {
    let fontSize = 32;
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueFontSize' ? fontSize : key === 'dialogueTextSpeed' ? 0.01 : '');
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    const preset = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.dialogueStyles!.find((preset) => preset.id === styleId)!;
    const config = { _id: `speaker-font-${styleId}`, speaker: '说话人', text: 'Hello', style: 'instant' as const, duration: 3, template: styleId,
      presentation: preset.renderer === 'image-dialogue-v1' ? { ...preset.params, renderer: 'image-dialogue-v1', styleId } as any : undefined };
    const renderer = new SubtitleRenderer();
    renderer.showDialogue(config).pause();
    const collectTexts = (container: PIXI.Container): PIXI.Text[] => container.children.flatMap((child) =>
      child instanceof PIXI.Text ? [child] : child instanceof PIXI.Container ? collectTexts(child) : []);
    const readTexts = () => collectTexts(stageState.subtitleLayer.children[0] as PIXI.Container);
    renderer.ensureDialogueOnStage(config, 1);
    const initialSpeaker = readTexts().find((text) => text.text.includes('说话人'))!;
    const speakerFontSize = initialSpeaker.style.fontSize;
    expect(readTexts().find((text) => text.text === 'Hello')!.style.fontSize).toBe(32);
    fontSize = 72;
    renderer.ensureDialogueOnStage(config, 1);
    expect(readTexts().find((text) => text.text.includes('说话人'))!.style.fontSize).toBe(speakerFontSize);
    expect(readTexts().find((text) => text.text === 'Hello')!.style.fontSize).toBe(72);
  });

  it.each(['typewriter', 'fadeIn', 'cinematic', 'instant'] as const)('plays %s subtitles in image dialogue with the entrance disabled', (style) => {
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueEntranceAnimation' ? false : key === 'dialogueTextSpeed' ? 0.01 : '');
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    const renderer = new SubtitleRenderer();
    const config = {
      _id: `pink-${style}`, speaker: '', text: 'Hello', style, duration: 2,
      presentation: {
        renderer: 'image-dialogue-v1' as const, styleId: 'pink-nameplate',
        textbox: { image: 'textbox.svg', x: 120, y: 792, width: 1680, height: 248 },
        text: { x: 198, y: 820, maxWidth: 1520, fontSize: 48, lineHeight: 68 },
      },
    };
    const timeline = renderer.showDialogue(config);
    timeline.pause();
    renderer.ensureDialogueOnStage(config, 0);
    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const text = container.children.find((child) => child instanceof PIXI.Text) as PIXI.Text;
    expect(container.alpha).toBe(1);
    expect(container.y).toBe(0);
    renderer.ensureDialogueOnStage(config, 0.001);
    if (style === 'typewriter') {
      expect(text.text).toBe('');
      expect(text.mask).toBeFalsy();
    }
    if (style === 'fadeIn' || style === 'cinematic') expect(text.alpha).toBeLessThan(1);
    if (style === 'cinematic') expect(text.y).toBeGreaterThan(config.presentation.text.y);
    renderer.ensureDialogueOnStage(config, 1);
    expect(text.alpha).toBe(1);
    expect(text.y).toBe(config.presentation.text.y);
    if (style === 'typewriter') expect(text.text).toBe('Hello');
    renderer.ensureDialogueOnStage(config, 0);
    expect(container.alpha).toBe(1);
    expect(container.y).toBe(0);
  });

  it('submits only revealed Chinese characters while the real dialogue playback coordinator advances', () => {
    const content = '粉色名牌应当逐字显示对白';
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueEntranceAnimation' ? false : key === 'dialogueTextSpeed' ? 0.1 : '');
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    vi.mocked(PIXI.CanvasTextMetrics.measureText).mockReturnValue({
      lines: [content], lineWidths: [content.length * 48], lineHeight: 62, maxLineWidth: content.length * 48,
      width: content.length * 48, height: 62, fontProperties: { ascent: 40, descent: 8, fontSize: 48 },
    } as any);
    const preset = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.dialogueStyles!.find((style) => style.id === 'pink-nameplate')!;
    const presentation = { ...preset.params, renderer: 'image-dialogue-v1', styleId: preset.id } as any;
    const config = { _id: 'pink-playback', speaker: '', text: content, style: 'typewriter' as const, duration: 3, presentation };
    const renderer = new SubtitleRenderer();
    const timeline = renderer.showDialogue(config);
    const master = gsap.timeline({ paused: true }).add(timeline, 1);
    const coordinator = new DialogueCoordinator(renderer, { stop: vi.fn(), setTextMouthAt: vi.fn(), startAudioDrivenLipSync: vi.fn() });
    const sync = (offset: number) => {
      master.seek(1 + offset, true);
      coordinator.sync(1 + offset, { ...config, startTime: 1 }, false, vi.fn(), (path) => path, vi.fn());
    };
    sync(0.15);
    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const text = container.children.find((child) => child instanceof PIXI.Text) as PIXI.Text;
    expect(text.text.replace(/\u200B/g, '')).toBe(content.slice(0, 1));
    sync(0.35);
    expect(text.text.replace(/\u200B/g, '')).toBe(content.slice(0, 3));
    sync(2);
    expect(text.text.replace(/\u200B/g, '')).toBe(content);
    sync(0.15);
    expect(text.text.replace(/\u200B/g, '')).toBe(content.slice(0, 1));
  });

  it('reveals only typed characters in minimal dialogue during coordinated playback', () => {
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueEntranceAnimation'
      ? false : key === 'dialogueTextSpeed' ? 0.1 : '');
    const content = '逐字显示';
    vi.mocked(PIXI.CanvasTextMetrics.measureText).mockReturnValue({
      lines: [content], lineWidths: [content.length * 48], lineHeight: 67, maxLineWidth: content.length * 48,
      width: content.length * 48, height: 67, fontProperties: { ascent: 40, descent: 8, fontSize: 48 },
    } as any);
    const config = {
      _id: 'minimal-coordinator-typewriter',
      speaker: '',
      text: content,
      style: 'typewriter' as const,
      template: 'minimal',
      duration: 2,
    };
    const renderer = new SubtitleRenderer();
    const dialogueTimeline = renderer.showDialogue(config);
    const master = gsap.timeline({ paused: true }).add(dialogueTimeline, 1);
    const coordinator = new DialogueCoordinator(renderer, {
      stop: vi.fn(),
      setTextMouthAt: vi.fn(),
      startAudioDrivenLipSync: vi.fn(),
    });
    const sync = (offset: number) => {
      master.seek(1 + offset, true);
      coordinator.sync(1 + offset, { ...config, startTime: 1 }, false, vi.fn(), (path) => path, vi.fn());
    };

    sync(0.05);
    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const getDialogueText = () => container.children
      .filter((child) => child instanceof PIXI.Text)
      .map((child) => (child as PIXI.Text).text.replace(/\u200B/g, ''))
      .join('');
    expect(getDialogueText()).toBe('');

    sync(0.15);
    expect(getDialogueText()).toBe('逐');
  });

  it('keeps wrapped image dialogue lines aligned while revealing Unicode characters and seeking backwards', () => {
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueEntranceAnimation' ? false : key === 'dialogueTextSpeed' ? 0.1 : '');
    vi.spyOn(PIXI.Texture, 'from').mockReturnValue(PIXI.Texture.WHITE);
    vi.mocked(PIXI.CanvasTextMetrics.measureText).mockReturnValue({
      lines: ['你\u200B好\u200B🙂', '再\u200B见'], lineWidths: [144, 96], lineHeight: 62, maxLineWidth: 144,
      width: 144, height: 124, fontProperties: { ascent: 40, descent: 8, fontSize: 48 },
    } as any);
    const renderer = new SubtitleRenderer();
    const config = {
      _id: 'pink-wrap', speaker: '', text: '你好🙂再见', style: 'typewriter' as const, duration: 2,
      presentation: {
        renderer: 'image-dialogue-v1' as const, styleId: 'pink-nameplate',
        textbox: { image: 'textbox.svg', x: 120, y: 792, width: 1680, height: 248 },
        text: { x: 176, y: 830, maxWidth: 144, fontSize: 48, lineHeight: 62, align: 'center' as const },
      },
    };
    renderer.showDialogue(config).pause();
    renderer.ensureDialogueOnStage(config, 0.25);
    const container = stageState.subtitleLayer.children[0] as PIXI.Container;
    const lines = container.children.filter((child) => child instanceof PIXI.Text) as PIXI.Text[];
    const content = () => lines.map((line) => line.text.replace(/\u200B/g, ''));
    expect(content()).toEqual(['你好', '']);
    const positions = lines.map((line) => [line.x, line.y]);
    expect(positions).toEqual([[176, 830], [200, 892]]);
    renderer.ensureDialogueOnStage(config, 0.35);
    expect(content()).toEqual(['你好🙂', '']);
    renderer.ensureDialogueOnStage(config, 0.45);
    expect(content()).toEqual(['你好🙂', '再']);
    renderer.ensureDialogueOnStage(config, 1);
    expect(content()).toEqual(['你好🙂', '再见']);
    renderer.ensureDialogueOnStage(config, 0.15);
    expect(content()).toEqual(['你', '']);
    expect(lines.map((line) => [line.x, line.y])).toEqual(positions);
    renderer.ensureDialogueOnStage(config, 0);
    expect(content()).toEqual(['', '']);
  });

  it('honors the global entrance switch for already scheduled dialogue', () => {
    let enabled = true;
    stageState.getSetting.mockImplementation((key: string) => key === 'dialogueEntranceAnimation' ? enabled : key === 'dialogueTextSpeed' ? 0.01 : '');
    const renderer = new SubtitleRenderer();
    const config = { _id: 'entrance-switch', speaker: '', text: 'Hello', style: 'instant' as const, duration: 2 };
    const timeline = renderer.showDialogue(config);
    timeline.pause();
    renderer.ensureDialogueOnStage(config, 0.05);
    expect(stageState.subtitleLayer.children[0].alpha).toBeLessThan(1);
    enabled = false;
    renderer.ensureDialogueOnStage(config, 0.05);
    expect(stageState.subtitleLayer.children[0].alpha).toBe(1);
    expect(stageState.subtitleLayer.children[0].y).toBe(0);
    enabled = true;
    renderer.ensureDialogueOnStage(config, 0.05);
    expect(stageState.subtitleLayer.children[0].alpha).toBeLessThan(1);
  });

  it('rebuilds a cached dialogue when the same statement moves to another screen position', () => {
    const renderer = new SubtitleRenderer();
    const bottomTimeline = renderer.showDialogue({
      _id: 'statement-1',
      speaker: '',
      text: 'Hello',
      style: 'instant',
      template: 'minimal',
      position: 'bottom',
      duration: 2,
    });

    bottomTimeline.seek(0.001, false);
    expect(stageState.subtitleLayer.children).toHaveLength(1);
    const bottomContainer = stageState.subtitleLayer.children[0];

    const topTimeline = renderer.showDialogue({
      _id: 'statement-1',
      speaker: '',
      text: 'Hello',
      style: 'instant',
      template: 'minimal',
      position: 'top',
      duration: 2,
    });

    expect(topTimeline).not.toBe(bottomTimeline);
    topTimeline.seek(0.001, false);

    expect(stageState.subtitleLayer.children).toHaveLength(1);
    expect(stageState.subtitleLayer.children[0]).not.toBe(bottomContainer);
  });

  it('returns the cached timeline for an unchanged dialogue statement', () => {
    const renderer = new SubtitleRenderer();
    const config = {
      _id: 'statement-2',
      speaker: '',
      text: 'Cached',
      style: 'instant' as const,
      position: 'bottom' as const,
      duration: 2,
    };

    const firstTimeline = renderer.showDialogue(config);
    const secondTimeline = renderer.showDialogue(config);

    expect(secondTimeline).toBe(firstTimeline);
  });

  it('reattaches cached dialogue during seek restoration and applies the requested offset', () => {
    const renderer = new SubtitleRenderer();
    const config = {
      _id: 'statement-3',
      speaker: '',
      text: 'Restore me',
      style: 'instant' as const,
      position: 'bottom' as const,
      duration: 2,
    };
    const timeline = renderer.showDialogue(config);
    timeline.seek(0.001, false);

    renderer.hideDialogue(false);
    expect(stageState.subtitleLayer.children).toHaveLength(0);

    renderer.ensureDialogueOnStage(config, 1);

    expect(stageState.subtitleLayer.children).toHaveLength(1);
    expect(renderer.getCurrentTimeline()).toBe(timeline);
  });

  it('animates dialogue removal without destroying the cached timeline target', () => {
    const renderer = new SubtitleRenderer();
    const timeline = renderer.showDialogue({
      _id: 'statement-4',
      speaker: '',
      text: 'Hide me',
      style: 'instant',
      position: 'bottom',
      duration: 2,
    });
    timeline.seek(0.001, false);

    const hideTween = renderer.hideDialogue(true);
    expect(hideTween).not.toBeNull();
    expect(renderer.getCurrentTimeline()).toBeNull();

    hideTween!.progress(1);

    expect(stageState.subtitleLayer.children).toHaveLength(0);
    expect(stageState.executeHook).toHaveBeenCalledWith('dialogue:hide', {});
  });

  it('reuses loaded fonts across repeated prepared-scene preloads', async () => {
    const renderer = new SubtitleRenderer();
    class FakeFontFace {
      static instances: FakeFontFace[] = [];
      constructor(public family: string, public source: string) {
        FakeFontFace.instances.push(this);
      }
      async load(): Promise<FakeFontFace> { return this; }
    }
    const previousFontFace = (globalThis as any).FontFace;
    (globalThis as any).FontFace = FakeFontFace;
    const replacedFonts = !(document as any).fonts;
    try {
      const fonts = (document as any).fonts ?? { add: vi.fn() };
      if (replacedFonts) (document as any).fonts = fonts;
      const add = vi.spyOn(fonts, 'add');

      const scene = {
        kind: 'prepared-compiled-scene',
        sourceSchemaVersion: 3,
        sceneId: 'font-dialogue',
        meta: { title: 'Font Dialogue' },
        durationSeconds: 2,
        actions: [{
          id: 'dialogue:font',
          time: 0,
          action: 'dialogue',
          source: { statementId: 'font', outputKey: 'primary' },
          params: {
            text: 'Hello',
            duration: 2,
            presentation: {
              renderer: 'dialog-text-v1',
              text: { fontFile: { source: 'fonts/test.ttf', runtimeUri: 'asset://fonts/test.ttf' }, fontFamily: 'TestFont' },
            },
          },
        }],
      } as any;

      await renderer.preloadPreparedScene(scene);
      expect(FakeFontFace.instances.length).toBe(1);
      expect(add).toHaveBeenCalledTimes(1);

      // Second preload of the same family+uri must not rebuild the font.
      await renderer.preloadPreparedScene(scene);
      expect(FakeFontFace.instances.length).toBe(1);
      expect(add).toHaveBeenCalledTimes(1);
    } finally {
      // Restore the globals this test replaced; vi.restoreAllMocks() in
      // afterEach only undoes spies, not direct assignments.
      (globalThis as any).FontFace = previousFontFace;
      if (replacedFonts) delete (document as any).fonts;
    }
  });

  it('does not preload unavailable dialogue panel images even if they carry a runtime URI', async () => {
    const renderer = new SubtitleRenderer();
    const load = vi.spyOn(PIXI.Assets, 'load').mockResolvedValue({} as any);
    const scene = {
      kind: 'prepared-compiled-scene',
      sourceSchemaVersion: 3,
      sceneId: 'missing-dialogue-image',
      meta: { title: 'Missing Dialogue Image' },
      durationSeconds: 2,
      actions: [{
        id: 'dialogue:missing-image',
        time: 0,
        action: 'dialogue',
        source: { statementId: 'missing-image', outputKey: 'primary' },
        params: {
          presentation: {
            renderer: 'image-dialogue-v1',
            textbox: {
              image: {
                source: 'images/missing.png',
                runtimeUri: 'asset://localhost/C:/project/images/missing.png',
                unavailable: true,
              },
            },
          },
        },
      }],
    } as any;

    try {
      await renderer.preloadPreparedScene(scene);
      expect(load).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  });

  it('preloads prepared dialogue UI textures before scheduling the scene', async () => {
    const renderer = new SubtitleRenderer();
    const load = vi.spyOn(PIXI.Assets, 'load').mockResolvedValue({} as any);

    await renderer.preloadPreparedScene({
      kind: 'prepared-compiled-scene',
      sourceSchemaVersion: 3,
      sceneId: 'image-dialogue',
      meta: { title: 'Image Dialogue' },
      durationSeconds: 2,
      actions: [{
        id: 'dialogue:image',
        time: 0,
        action: 'dialogue',
        source: { statementId: 'image', outputKey: 'primary' },
        params: {
          text: 'Hello',
          duration: 2,
          presentation: {
            renderer: 'image-dialogue-v1',
            textbox: { image: { source: 'images/textbox.png', runtimeUri: 'asset://images/textbox.png' } },
            namebox: { image: { source: 'images/namebox.png', runtimeUri: 'asset://images/namebox.png' } },
            text: {},
          },
        },
      }],
    } as any);

    expect(load).toHaveBeenCalledWith('asset://images/textbox.png');
    expect(load).toHaveBeenCalledWith('asset://images/namebox.png');
  });
});
