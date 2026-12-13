/**
 * 乘客端的訊息處理：去重、月台判斷與篩選、車站鎖定。不依賴 React，可直接測試。
 *
 * - 去重：同一組 (stationId, platform, seq, 內容) 在 30 秒內只顯示一次（站務端會送兩次）。
 *   比對內容是因為同一站可能有兩台站務筆電，各自的 seq 可能剛好相同。
 * - 月台自動判斷：最近 20 秒內收到的訊息中，訊號品質最高者的月台即「目前所在月台」；
 *   只顯示該月台與全站（platform 0）的廣播。聲音天生帶有位置資訊：離喇叭越近、品質越高。
 * - 全站廣播與緊急廣播一律顯示。
 * - 車站：鎖定第一個收到的 stationId；收到其他站的訊號時先提示、不顯示內容。
 *   原車站已經 60 秒沒有任何廣播（乘客搭車到了下一站），或收到的是緊急廣播（聽得到就代表人在那裡）時，
 *   自動改收新車站；乘客也可以手動改收。
 * - 防偽：沒通過令牌驗證的一般廣播不顯示；緊急廣播一律顯示，但標示驗證狀態（數位簽章另外驗證）。
 *   未驗證的訊息不會鎖定或切換車站、不納入月台判斷，也不會讓之後到達的真廣播被當成重複而略過。
 */
import type { Message } from '../../modem/protocol.ts';

export const DEDUPE_MS = 30_000;
export const PLATFORM_WINDOW_MS = 20_000;
/** 原車站超過這段時間沒有任何廣播，又收到別的車站時，自動改收新車站 */
export const STATION_SWITCH_MS = 60_000;
/** 歷史紀錄最多保留幾則（長時間開著時避免無限累積） */
export const HISTORY_LIMIT = 200;

/** 訊息內容的指紋（去重用） */
const fingerprint = (m: Message): string =>
  m.type === 'template' ? `t${m.templateId}:${m.p1}:${m.p2}` : `x${m.text}`;

export interface ReceiveMeta {
  /** 訊號品質（0～1） */
  quality: number;
  /** RS 修正的位元組數 */
  fixed: number;
  /** 是否靠重送合併解出 */
  combined: boolean;
  /** 是否為緊急類模板 */
  emergency: boolean;
  /** 時間槽令牌是否驗證通過 */
  verified: boolean;
}

/** 緊急廣播的數位簽章狀態：pending = 等待簽章；missing = 逾時沒收到；unavailable = 這支手機無法驗證（不支援或沒有公鑰） */
export type SignatureState = 'pending' | 'verified' | 'failed' | 'missing' | 'unavailable';
/** 等簽章多久之後視為沒收到 */
export const SIGNATURE_WAIT_MS = 40_000;

export interface Announcement {
  /** 唯一 id（去重鍵＋時間） */
  id: string;
  msg: Message;
  meta: ReceiveMeta;
  /** 收到時間（ms） */
  at: number;
  /** 是否顯示在看板上（月台篩選後） */
  shown: boolean;
  /** 緊急廣播的數位簽章狀態（一般廣播沒有） */
  signature?: SignatureState;
}

export type ReceiveStatus = 'new' | 'duplicate' | 'other-station';

export interface ReceiveResult {
  status: ReceiveStatus;
  announcement: Announcement | null;
  /** 這則訊息讓接收端自動改收另一個車站時，原本的車站 id */
  switchedFrom?: number;
}

interface Observation {
  platform: number;
  quality: number;
  at: number;
}

export class Inbox {
  /** 鎖定的車站 */
  stationId: number | null = null;
  /** 月台模式 */
  platformMode: 'auto' | 'manual' = 'auto';
  manualPlatform = 1;
  /** 本次接收的所有廣播（新的在前） */
  history: Announcement[] = [];
  /** 最近一次收到的其他車站 id */
  otherStation: number | null = null;

  private seen = new Map<string, number>();
  private obs: Observation[] = [];
  /** 最近一次收到鎖定車站訊息的時間 */
  private lastHeard = -Infinity;

  /** 處理一則解碼成功的訊息 */
  receive(msg: Message, meta: ReceiveMeta, now: number): ReceiveResult {
    let switchedFrom: number | undefined;
    if (!meta.verified) {
      // 未驗證：不影響車站鎖定；別站的一般廣播照舊只提示
      if (this.stationId !== null && msg.stationId !== this.stationId && !meta.emergency) {
        this.otherStation = msg.stationId;
        return { status: 'other-station', announcement: null };
      }
    } else if (this.stationId === null) {
      this.stationId = msg.stationId;
    } else if (msg.stationId !== this.stationId) {
      if (!meta.emergency && now - this.lastHeard < STATION_SWITCH_MS) {
        this.otherStation = msg.stationId;
        return { status: 'other-station', announcement: null };
      }
      switchedFrom = this.stationId;
      this.switchStation(msg.stationId, now);
    }
    if (meta.verified) {
      this.lastHeard = now;
      // 月台觀測：重複的第二次傳送也算，品質資訊越多判斷越準
      if (msg.platform > 0) this.obs.push({ platform: msg.platform, quality: meta.quality, at: now });
    }
    this.obs = this.obs.filter((o) => now - o.at <= PLATFORM_WINDOW_MS);

    // 驗證與否分開去重：偽造的副本先到，也不會讓真的廣播被當成重複
    const key = `${msg.stationId}/${msg.platform}/${msg.seq}/${fingerprint(msg)}/${meta.verified ? 'v' : 'u'}`;
    for (const [k, t] of this.seen) if (now - t > DEDUPE_MS) this.seen.delete(k);
    const prev = this.seen.get(key);
    if (prev !== undefined && now - prev <= DEDUPE_MS) return { status: 'duplicate', announcement: null };
    this.seen.set(key, now);

    const a: Announcement = {
      id: `${key}@${now}`,
      msg,
      meta,
      at: now,
      shown: this.isVisible(msg, meta, now),
      signature: meta.emergency ? 'pending' : undefined,
    };
    this.history.unshift(a);
    if (this.history.length > HISTORY_LIMIT) this.history.length = HISTORY_LIMIT;
    return { status: 'new', announcement: a, switchedFrom };
  }

  /**
   * 改收另一個車站（自動切換，或乘客按「改收這個車站」）。
   * 月台觀測屬於舊車站，一併清除；去重鍵含 stationId，不需要清。歷史紀錄保留。
   */
  switchStation(stationId: number, now: number): void {
    if (this.stationId === stationId) return;
    this.stationId = stationId;
    this.otherStation = null;
    this.obs = [];
    // 視為剛收到新車站：原車站的零星訊號要再安靜 60 秒才會切回去，避免來回切換
    this.lastHeard = now;
  }

  /** 設定月台判斷方式 */
  setPlatformMode(mode: 'auto' | 'manual', manualPlatform: number): void {
    this.platformMode = mode;
    this.manualPlatform = manualPlatform;
  }

  /** 目前判斷的月台（自動：最近 20 秒品質最高者；沒有資料時為 null） */
  currentPlatform(now: number): number | null {
    if (this.platformMode === 'manual') return this.manualPlatform;
    let best: Observation | null = null;
    for (const o of this.obs)
      if (now - o.at <= PLATFORM_WINDOW_MS && (!best || o.quality > best.quality)) best = o;
    return best ? best.platform : null;
  }

  /** 這則訊息是否應該顯示 */
  isVisible(msg: Message, meta: ReceiveMeta, now: number): boolean {
    if (meta.emergency) return true;
    if (!meta.verified) return false;
    if (msg.platform === 0) return true;
    const p = this.currentPlatform(now);
    return p === null || p === msg.platform;
  }

  /**
   * 更新緊急廣播的簽章狀態（match 選出要更新的廣播）；有更新時回傳 true。
   * 換成新物件，讓 React 重新繪製。
   */
  setSignature(match: (a: Announcement) => boolean, state: SignatureState): boolean {
    let changed = false;
    this.history = this.history.map((a) => {
      if (!a.signature || a.signature === 'verified' || !match(a)) return a;
      changed = true;
      return { ...a, signature: state };
    });
    return changed;
  }

  /** 等太久還沒收到簽章的緊急廣播標成 missing */
  expireSignatures(now: number): boolean {
    return this.setSignature((a) => a.signature === 'pending' && now - a.at > SIGNATURE_WAIT_MS, 'missing');
  }

  /** 重新開始（換站或使用者清除） */
  reset(): void {
    this.stationId = null;
    this.otherStation = null;
    this.history = [];
    this.seen.clear();
    this.obs = [];
    this.lastHeard = -Infinity;
  }
}
