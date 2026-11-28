import { describe, expect, it } from 'vitest';
import { computeBrowserViewBounds } from '../src/renderer/services/browserview-bounds';

describe('fixed viewport BrowserView bounds', () => {
  it('uses the available area unchanged when the sidebar is closed', () => {
    expect(computeBrowserViewBounds({ x: 0, y: 94, width: 1280, height: 706 }, 0)).toEqual({
      x: 0, y: 94, width: 1280, height: 706,
    });
  });

  it('restores the full viewport width behind the right-side clipping edge', () => {
    expect(computeBrowserViewBounds({ x: 380, y: 94, width: 900, height: 706 }, 380)).toEqual({
      x: 380, y: 94, width: 1280, height: 706,
    });
  });

  it('rounds native bounds and guards empty dimensions', () => {
    expect(computeBrowserViewBounds({ x: 379.6, y: 94.4, width: 0, height: 0 }, 380)).toEqual({
      x: 380, y: 94, width: 380, height: 1,
    });
  });
});
