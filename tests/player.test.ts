// 站務端播放器：緊急廣播插隊、混音防削波
import { describe, expect, it } from 'vitest';
import { insertByPriority, renderBroadcastWav, type BroadcastJob } from '../src/audio/player.ts';
import { PEAK_CEILING, chime, limitPeak, mixInto } from '../src/audio/signals.ts';
import { DEFAULTS, SYNTH } from '../src/modem/config.ts';
import { synthesize } from '../src/modem/fsk.ts';
import { encodeMessage } from '../src/modem/protocol.ts';

const payload = encodeMessage({
  type: 'template',
  stationId: 1,
  platform: 1,
  seq: 1,
  packVersion: 1,
  templateId: 10,
  p1: 1,
  p2: 0,
});

const job = (id: number, emergency = false, patch: Partial<BroadcastJob> = {}): BroadcastJob => ({
  id,
  label: `#${id}`,
  payload,
  route: 'both',
  cfg: DEFAULTS,
  amp: 0.5,
  chime: true,
  speech: null,
  repeats: 1,
  silent: false,
  emergency,
  ...patch,
});

const ids = (q: BroadcastJob[]) => q.map((j) => j.id);

describe('播放佇列優先順序', () => {
  it('一般廣播先來後到', () => {
    let q: BroadcastJob[] = [];
    for (const j of [job(1), job(2), job(3)]) q = insertByPriority(q, j);
    expect(ids(q)).toEqual([1, 2, 3]);
  });

  it('緊急廣播排到所有一般廣播前面，緊急廣播之間維持先來後到', () => {
    let q = [job(1), job(2), job(3)];
    q = insertByPriority(q, job(10, true));
    expect(ids(q)).toEqual([10, 1, 2, 3]);
    q = insertByPriority(q, job(11, true));
    expect(ids(q)).toEqual([10, 11, 1, 2, 3]);
    q = insertByPriority(q, job(4));
    expect(ids(q)).toEqual([10, 11, 1, 2, 3, 4]);
  });

  it('不修改原本的佇列', () => {
    const q = [job(1)];
    insertByPriority(q, job(2, true));
    expect(ids(q)).toEqual([1]);
  });
});

describe('混音防削波', () => {
  it('音量開到上限時，叮咚聲＋高頻訊號相加會超過 1.0（不限制就會削波）', () => {
    const fs = 48000;
    const st = mixInto(null, synthesize(payload, DEFAULTS, fs, SYNTH.maxAmp), 'both', 0);
    mixInto(st, chime(fs), 'both', 0);
    const peak = st.left.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeGreaterThan(1);
    const g = limitPeak(st);
    expect(g).toBeLessThan(1);
    const after = st.left.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(after).toBeLessThanOrEqual(PEAK_CEILING + 1e-6);
    expect(after).toBeGreaterThan(PEAK_CEILING - 1e-3);
  });

  it('沒有超過上限時不縮放', () => {
    const st = { left: Float32Array.of(0.5, -0.9), right: Float32Array.of(0.1, 0) };
    expect(limitPeak(st)).toBe(1);
    expect(Array.from(st.left)).toEqual([0.5, Float32Array.of(-0.9)[0]]);
  });

  it('兩個聲道用同一個增益縮放（維持聲道間的相對音量）', () => {
    const st = { left: Float32Array.of(2, 0), right: Float32Array.of(1, 0) };
    limitPeak(st, 1);
    expect(st.left[0]).toBeCloseTo(1);
    expect(st.right[0]).toBeCloseTo(0.5);
  });

  it('下載的 WAV（音量上限、叮咚聲、重送 2 次）沒有任何削波的樣本', () => {
    const wav = renderBroadcastWav(job(1, true, { amp: SYNTH.maxAmp, repeats: 2 }), 48000);
    const pcm = new Int16Array(wav.buffer.slice(44));
    let peak = 0;
    for (const v of pcm) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeGreaterThan(0.9 * 32767);
    expect(peak).toBeLessThan(32767);
  });
});
