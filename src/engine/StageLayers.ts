import * as PIXI from 'pixi.js';
import type { LayerName } from '../api/types/common';

/** Layers that move with the camera */
const SCENE_LAYERS: LayerName[] = [
  'background',
  'characters',
  'effects',
  'customAnimation',
];

/** Layers that stay fixed on screen (UI) */
const UI_LAYERS: LayerName[] = [
  'lightingOverlay',
  'subtitle',
  'overlay',
];

export function createStageLayers(stage: PIXI.Container) {
  const layers = new Map<LayerName, PIXI.Container>();
  const sceneContainer = new PIXI.Container();
  const uiContainer = new PIXI.Container();
  sceneContainer.sortableChildren = true;
  uiContainer.sortableChildren = true;
  stage.addChild(sceneContainer);
  stage.addChild(uiContainer);

  for (const [index, name] of SCENE_LAYERS.entries()) {
    const layer = new PIXI.Container();
    layer.name = name;
    layer.sortableChildren = true;
    layer.zIndex = index * 10;
    layers.set(name, layer);
    sceneContainer.addChild(layer);
  }

  for (const name of UI_LAYERS) {
    // End Pixi's blend instructions before subtitles and keep tint geometry in screen space.
    const layer = new PIXI.Container({ isRenderGroup: name === 'lightingOverlay' });
    layer.name = name;
    layer.sortableChildren = true;
    layers.set(name, layer);
    uiContainer.addChild(layer);
  }
  return { layers, sceneContainer, uiContainer };
}
