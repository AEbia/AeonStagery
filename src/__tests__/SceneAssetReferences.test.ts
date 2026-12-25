import { describe, expect, it } from 'vitest';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument } from '../api/types/semantic-scene';
import {
  collectSceneAssetDependencyPaths,
  iterateSceneAssetReferences,
} from '../services/semantic-scene/SceneAssetReferences';

function makeScene(prefix = ''): CurrentSceneDocument {
  return {
    schemaVersion: SCENE_SCHEMA_VERSION,
    sceneId: 'source-assets',
    meta: {
      title: 'Source assets',
      characters: [{
        id: 'hero', name: 'Hero', model: `${prefix}figure/hero.model3.json`,
        variants: [{ name: 'casual', model: `${prefix}figure/casual.model3.json` }],
      }],
    },
    statements: [{
      id: 'first', time: 2, type: 'dialogue',
      params: {
        speakerId: 'hero', text: 'images/textbox.png', durationSeconds: 3,
        voice: `${prefix}vocal/line.ogg`,
        presentation: {
          renderer: 'image-dialogue-v1',
          textbox: { image: `${prefix}images/textbox.png`, x: 0, y: 800, width: 1920 },
          namebox: { image: `${prefix}images/namebox.png`, x: 0, y: 700, width: 320 },
          text: { fontFile: `${prefix}fonts/body.ttf`, x: 40, y: 840, maxWidth: 1800 },
          speaker: { fontFile: `${prefix}fonts/speaker.ttf`, fontFamily: 'fonts/speaker.ttf' },
        },
      },
      companions: [{
        id: 'sound', anchor: 'end', offset: -0.5, type: 'audio',
        params: { role: 'sfx', mode: 'play', instanceId: 'click', file: `${prefix}audio/click.wav` },
      }, {
        id: 'performance', anchor: 'start', offset: 0, type: 'characterPerformance',
        params: { target: 'hero', motion: { kind: 'resource', key: 'motions/wave.motion3.json' }, expression: 'expressions/smile.exp3.json' },
      }],
    }, {
      id: 'second', time: 6, type: 'dialogue',
      params: { speakerId: 'hero', text: 'Second', durationSeconds: 1 },
      companions: [{
        id: 'sound', anchor: 'start', offset: 0, type: 'audio',
        params: { role: 'sfx', mode: 'play', instanceId: 'click', file: `${prefix}audio/click.wav` },
      }],
    }],
  };
}

describe('scene source asset references', () => {
  it('preserves source order, nested fields, and the parent identity of repeated companion ids', () => {
    const scene = makeScene();
    const references = [...iterateSceneAssetReferences(scene)];

    expect(references.map((reference) => reference.value)).toEqual([
      'figure/hero.model3.json',
      'figure/casual.model3.json',
      'vocal/line.ogg',
      'images/textbox.png',
      'images/namebox.png',
      'fonts/body.ttf',
      'fonts/speaker.ttf',
      'audio/click.wav',
      'audio/click.wav',
    ]);
    expect(references.map((reference) => reference.path)).toEqual([
      'meta.characters[0].model',
      'meta.characters[0].variants[0].model',
      'params.voice',
      'params.presentation.textbox.image',
      'params.presentation.namebox.image',
      'params.presentation.text.fontFile',
      'params.presentation.speaker.fontFile',
      'params.file',
      'params.file',
    ]);
    expect(references.map((reference) => [reference.kind, reference.resourceKind])).toEqual([
      ['figure', 'live2dModel'], ['figure', 'live2dModel'], ['vocal', 'voice'],
      ['images', 'image'], ['images', 'image'], ['images', 'font'], ['images', 'font'],
      ['generic', 'sfx'], ['generic', 'sfx'],
    ]);
    expect(references.map((reference) => reference.scope === 'statement' ? reference.source : 'metadata')).toEqual([
      'metadata', 'metadata',
      ...Array.from({ length: 5 }, () => ({ statementId: 'first' })),
      { statementId: 'first', companionId: 'sound' },
      { statementId: 'second', companionId: 'sound' },
    ]);
    expect(scene).toEqual(makeScene());
  });

  it('rewrites only declared asset fields on a detached source, including nested presentation and companions', () => {
    const original = makeScene();
    const detached = structuredClone(original);

    for (const reference of iterateSceneAssetReferences(detached)) {
      reference.replace(`project/${reference.value}`);
    }

    // Text, font family names, motion/expression keys, ids, timing, and anchors
    // deliberately resemble references but must survive exactly as authored.
    expect(detached).toEqual(makeScene('project/'));
    expect(original).toEqual(makeScene());
  });

  it('can normalize character metadata without visiting statement fields', () => {
    const scene = makeScene();
    for (const reference of iterateSceneAssetReferences({ meta: scene.meta })) {
      reference.replace(`@mount/library/${reference.value}`);
    }

    expect(scene.meta.characters).toEqual(makeScene('@mount/library/').meta.characters);
    expect(scene.statements).toEqual(makeScene().statements);
  });

  it('collects trimmed dependency paths once in first-use order without changing the source', () => {
    const scene: CurrentSceneDocument = {
      schemaVersion: SCENE_SCHEMA_VERSION, sceneId: 'duplicates',
      meta: {
        title: 'Duplicates',
        characters: [{ id: 'hero', name: 'Hero', model: '  figure/hero.model3.json ', variants: [
          { name: 'same', model: 'figure/hero.model3.json' },
          { name: 'empty', model: '' },
        ] }],
      },
      statements: [{
        id: 'line', time: 0, type: 'dialogue',
        params: { text: 'Line', durationSeconds: 1, voice: ' vocal/line.ogg ' },
        companions: [{
          id: 'sound', anchor: 'end', offset: 0, type: 'audio',
          params: { role: 'sfx', mode: 'play', instanceId: 'line', file: 'vocal/line.ogg' },
        }],
      }, {
        id: 'empty', time: 1, type: 'dialogue',
        params: { text: 'No voice', durationSeconds: 1, voice: '  ' },
      }],
    };
    const original = structuredClone(scene);

    expect(collectSceneAssetDependencyPaths(scene)).toEqual(['figure/hero.model3.json', 'vocal/line.ogg']);
    expect(collectSceneAssetDependencyPaths(makeScene())).toEqual([
      'figure/hero.model3.json', 'figure/casual.model3.json', 'vocal/line.ogg',
      'images/textbox.png', 'images/namebox.png', 'fonts/body.ttf', 'fonts/speaker.ttf', 'audio/click.wav',
    ]);
    expect(scene).toEqual(original);
  });
});
