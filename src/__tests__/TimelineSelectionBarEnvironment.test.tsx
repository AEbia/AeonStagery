/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { LooseTimelineAction as SceneAction } from './fixtures/TimelineTestTypes';
import { TimelineSelectionBar } from '../ui/timeline/TimelineSelectionBar';

describe('TimelineSelectionBar environment summary', () => {
  it('identifies an environment action by its layer ID rather than its label', () => {
    const action = {
      _id: 'env_1',
      action: 'transformEnvironmentLayer',
      time: 2,
      params: {
        layerId: 'fog-layer-internal',
        label: '前景雾',
        duration: 1.5,
      },
    } as SceneAction;

    render(
      <TimelineSelectionBar
        selectedCount={1}
        action={action}
        trackLabel="环境画面"
        issueCount={0}
        hasRepeatWarning={false}
        canSplit={false}
        onSeek={vi.fn()}
        onReveal={vi.fn()}
        onClear={vi.fn()}
        onCopy={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
        onSplit={vi.fn()}
        onAlignToPlayhead={vi.fn()}
        onSelectAdjacent={vi.fn()}
        onChangeTrack={vi.fn()}
      />,
    );

    expect(screen.getByTestId('timeline-selection-bar').textContent).toContain('fog-layer-internal');
    expect(screen.getByTestId('timeline-selection-bar').textContent).not.toContain('前景雾');
    expect(screen.getAllByText('环境画面').length).toBeGreaterThan(0);
  });

  it('displays clean short motion and expression names instead of raw package prefixes', () => {
    const baseProps = {
      selectedCount: 1,
      trackLabel: '角色',
      issueCount: 0,
      hasRepeatWarning: false,
      canSplit: false,
      onSeek: vi.fn(),
      onReveal: vi.fn(),
      onClear: vi.fn(),
      onCopy: vi.fn(),
      onDuplicate: vi.fn(),
      onDelete: vi.fn(),
      onSplit: vi.fn(),
      onAlignToPlayhead: vi.fn(),
      onSelectAdjacent: vi.fn(),
      onChangeTrack: vi.fn(),
    };

    const { rerender } = render(
      <TimelineSelectionBar
        {...baseProps}
        action={{
          _id: 'm_1',
          action: 'playMotion',
          time: 1,
          params: { motion: { kind: 'resource', key: 'daily@group/alice:mtn_smile02' } },
        } as SceneAction}
      />,
    );
    expect(screen.getByTestId('timeline-selection-bar').textContent).toContain('动作: mtn_smile02');
    expect(screen.getByTestId('timeline-selection-bar').textContent).not.toContain('daily@');

    rerender(
      <TimelineSelectionBar
        {...baseProps}
        action={{
          _id: 'e_1',
          action: 'setExpression',
          time: 2,
          params: { expression: 'daily@alice:happy' },
        } as SceneAction}
      />,
    );
    expect(screen.getByTestId('timeline-selection-bar').textContent).toContain('表情: happy');
    expect(screen.getByTestId('timeline-selection-bar').textContent).not.toContain('daily@');
  });
});
