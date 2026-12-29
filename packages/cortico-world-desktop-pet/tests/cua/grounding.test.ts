import { describe, expect, it } from 'vitest';
import type { DriverElement } from '../../src/cua/driver.ts';
import { buildGroundedAccessibilityView as view } from '../../src/cua/grounding.ts';

const geom = { bounds: { x: 100, y: 200, width: 400, height: 300 }, width: 800, height: 600 };
const el = (token: string, role: string, label: string, actions: string[] = [], x = 120): DriverElement => ({ token, role, label, actions, index: null, value: '', parentIndex: null, depth: null, frame: { x, y: 230, width: 80, height: 40 } });

describe('grounded accessibility', () => {
  it('filters stale snapshot tokens and noise, deduplicates wrappers and ranks press before edit before observe', () => {
    const result = view([el('s:1', 'AXStaticText', 'Caption'), el('s:2', 'AXTextField', 'Title'), el('s:3', 'AXButton', 'Save', ['press']), el('s:4', 'AXButton', 'Save', ['press']), el('s:5', 'AXGroup', ''), el('old:1', 'AXButton', 'Old', ['press'])], 's', geom);
    expect(result.pressableCount).toBe(1);
    expect(result.editableCount).toBe(1);
    expect(result.lines).toHaveLength(3);
    expect(result.lines[0]).toContain('[press]');
    expect(result.lines[1]).toContain('[edit]');
    expect(result.lines[2]).toContain('[observe]');
  });

  it('maps a nonzero desktop origin to Retina pixels and leaves off-window coordinates absent', () => {
    expect(view([el('s:1', 'AXButton', 'Save', ['press'])], 's', geom).lines[0]).toContain('@(120,100)');
    expect(view([el('s:1', 'AXButton', 'Save', ['press'], 900)], 's', geom).lines[0]).not.toContain('@(');
  });

  it('reports unchanged only when control geometry and actions also remain unchanged', () => {
    const before = view([el('s:1', 'AXButton', 'Save', ['press'])], 's', geom);
    expect(view([el('n:1', 'AXButton', 'Save', ['press'])], 'n', geom, { prevTokens: before.tokenSet }).diffSummary).toContain('unchanged');
    expect(view([el('n:1', 'AXButton', 'Save', ['press'], 200)], 'n', geom, { prevTokens: before.tokenSet }).diffSummary).not.toContain('unchanged');
    expect(view([el('n:1', 'AXButton', 'Save', ['press', 'showMenu'])], 'n', geom, { prevTokens: before.tokenSet }).diffSummary).not.toContain('unchanged');
  });
});
