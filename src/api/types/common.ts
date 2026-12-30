export type Vec2 = [number, number] | { x: number; y: number };

export type LayerName =
  | 'background'
  | 'characters'
  | 'effects'
  | 'customAnimation'
  | 'lightingOverlay'
  | 'subtitle'
  | 'overlay';
