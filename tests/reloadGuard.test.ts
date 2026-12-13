// 有新版本時的自動重新整理：接收或播放中延後到結束後
import { describe, expect, it, vi } from 'vitest';
import { createReloadGuard } from '../src/app/reloadGuard.ts';

describe('延後自動重新整理', () => {
  it('沒有在接收或播放：立刻重新整理', () => {
    const reload = vi.fn();
    createReloadGuard(reload).request();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('接收中：等釋放後才重新整理，而且只重新整理一次', () => {
    const reload = vi.fn();
    const g = createReloadGuard(reload);
    const release = g.hold();
    g.request();
    g.request();
    expect(reload).not.toHaveBeenCalled();
    expect(g.pending).toBe(true);
    release();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(g.pending).toBe(false);
  });

  it('多個頁面同時 hold：全部釋放後才重新整理；重複釋放只算一次', () => {
    const reload = vi.fn();
    const g = createReloadGuard(reload);
    const a = g.hold();
    const b = g.hold();
    g.request();
    a();
    a();
    expect(reload).not.toHaveBeenCalled();
    b();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('沒有新版本時，釋放不會重新整理', () => {
    const reload = vi.fn();
    const g = createReloadGuard(reload);
    g.hold()();
    expect(reload).not.toHaveBeenCalled();
  });
});
