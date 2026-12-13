// 測試 2：協定 v3（v2 加上令牌與簽章片段）
import { describe, expect, it } from 'vitest';
import {
  MAX_TEXT_BYTES,
  ProtocolError,
  decodeMessage,
  decodePacket,
  encodeMessage,
  encodeSignaturePart,
  isNewerPack,
  truncateUtf8,
  utf8Length,
  type Message,
} from '../src/modem/protocol.ts';
import { DEFAULTS } from '../src/modem/config.ts';

const TOKEN = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 250);
const tpl = (o: Partial<Extract<Message, { type: 'template' }>>): Message => ({
  type: 'template',
  stationId: 0,
  platform: 0,
  seq: 0,
  packVersion: 0,
  templateId: 0,
  p1: 0,
  p2: 0,
  token: TOKEN,
  ...o,
});

describe('協定 v3', () => {
  it('模板封包：編碼為 16 bytes（含 8 bytes 令牌），解碼來回一致', () => {
    const m = tpl({ stationId: 1, platform: 2, seq: 77, packVersion: 3, templateId: 10, p1: 4 });
    const b = encodeMessage(m);
    expect(b.length).toBe(16);
    expect(b[0]).toBe(0x31);
    expect(Array.from(b.slice(8))).toEqual(Array.from(TOKEN));
    expect(decodeMessage(b)).toEqual(m);
  });

  it('沒有令牌時填 0', () => {
    const b = encodeMessage(tpl({ token: undefined }));
    expect(Array.from(decodeMessage(b).token!)).toEqual(Array(8).fill(0));
  });

  it('文字封包：UTF-8 中文與表情符號來回一致', () => {
    for (const text of ['列車延誤5分鐘', 'Hello 月台 🚆', 'a']) {
      const m: Message = { type: 'text', stationId: 255, platform: 0, seq: 255, text, token: TOKEN };
      const b = encodeMessage(m);
      expect(b[0]).toBe(0x32);
      expect(b.length).toBe(4 + utf8Length(text) + 8);
      expect(decodeMessage(b)).toEqual(m);
    }
  });

  it('簽章片段：36 bytes，來回一致；不能當成廣播訊息解碼', () => {
    const data = Uint8Array.from({ length: 32 }, (_, i) => i);
    const b = encodeSignaturePart({ stationId: 3, seq: 200, part: 1, data });
    expect(b.length).toBe(36);
    expect(b[0]).toBe(0x33);
    expect(decodePacket(b)).toEqual({ type: 'signature', stationId: 3, seq: 200, part: 1, data });
    expect(() => decodeMessage(b)).toThrow(/簽章片段/);
    expect(() => encodeSignaturePart({ stationId: 3, seq: 1, part: 2, data })).toThrow(ProtocolError);
    expect(() => decodePacket([...b.slice(0, 3), 2, ...data])).toThrow(/片段編號/);
    expect(() => decodePacket(b.slice(0, 20))).toThrow(/長度/);
  });

  it('欄位邊界值', () => {
    for (const platform of [0, 15])
      for (const v of [0, 255]) {
        const m = tpl({ stationId: v, platform, seq: v, packVersion: v, templateId: v, p1: v, p2: v });
        expect(decodeMessage(encodeMessage(m))).toEqual(m);
      }
    expect(() => encodeMessage(tpl({ stationId: 256 }))).toThrow(ProtocolError);
    expect(() => encodeMessage(tpl({ platform: 16 }))).toThrow(ProtocolError);
    expect(() => encodeMessage(tpl({ seq: -1 }))).toThrow(ProtocolError);
    expect(() => encodeMessage(tpl({ p1: 1.5 }))).toThrow(ProtocolError);
  });

  it('文字長度：最多 36 bytes，整個 payload 不超過 maxLen', () => {
    expect(MAX_TEXT_BYTES).toBe(36);
    const max = 'a'.repeat(36);
    expect(encodeMessage({ type: 'text', stationId: 1, platform: 1, seq: 1, text: max }).length).toBe(
      DEFAULTS.maxLen,
    );
    expect(() => encodeMessage({ type: 'text', stationId: 1, platform: 1, seq: 1, text: max + 'b' })).toThrow(
      ProtocolError,
    );
    expect(() => encodeMessage({ type: 'text', stationId: 1, platform: 1, seq: 1, text: '' })).toThrow(
      ProtocolError,
    );
    // 中文 3 bytes：12 個字 = 36 bytes
    expect(utf8Length(truncateUtf8('測'.repeat(20)))).toBe(36);
    expect(truncateUtf8('ab測', 4)).toBe('ab');
  });

  it('packVersion 循環比較：255 之後回到 0 仍判斷為較新', () => {
    expect(isNewerPack(2, 1)).toBe(true);
    expect(isNewerPack(1, 1)).toBe(false);
    expect(isNewerPack(1, 2)).toBe(false);
    expect(isNewerPack(0, 255)).toBe(true);
    expect(isNewerPack(3, 250)).toBe(true);
    expect(isNewerPack(250, 3)).toBe(false);
  });

  it('解碼時拒絕錯誤的版本、型別、長度與 UTF-8', () => {
    const z = Array(8).fill(0);
    // 舊版（v2）封包不再接受
    expect(() => decodeMessage([0x21, 1, 1, 1, 1, 1, 1, 1])).toThrow(/版本/);
    expect(() => decodeMessage([0x34, 1, 1, 1, 1, 1, 1, 1, ...z])).toThrow(/型別/);
    expect(() => decodeMessage([0x31, 1, 1, 1, 1, 1, 1, ...z])).toThrow(/長度/);
    expect(() => decodeMessage([0x31, 1, 16, 1, 1, 1, 1, 1, ...z])).toThrow(/月台/);
    expect(() => decodeMessage([0x32, 1, 1, 1, 0xff, 0xfe, ...z])).toThrow(/UTF-8/);
    expect(() => decodeMessage([0x32, 1, 1, 1, ...z])).toThrow(/太短/);
    expect(() => decodeMessage([0x32, 1, 1])).toThrow(/太短/);
  });
});
