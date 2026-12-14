/**
 * 乘客端（#/ 或 #/rx）：一鍵開始接收 → 字幕看板（依手機語言自動選字幕語言）、月台判斷、緊急畫面、歷史紀錄。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { WithData, type AppData } from '../../app/data.tsx';
import { PageHead, clock, illust, useHoldReload } from '../../app/ui.tsx';
import { PipelineStoppedError, ReceiverPipeline } from '../../audio/receiverPipeline.ts';
import type { LevelInfo, RxMode, WorkerFailure, WorkerMessage } from '../../audio/protocol.ts';
import { CAPTION_LANGS, isCaptionLang, LANG_LABELS, LANG_TAGS, type CaptionLang } from '../../data/schema.ts';
import { UI, uiLangFor, type UiDict } from '../../i18n/index.ts';
import { CANDIDATES, LOW_BAND_F0, MODES, type ModemConfig } from '../../modem/config.ts';
import { ProtocolError, decodePacket, encodeMessage, isNewerPack } from '../../modem/protocol.ts';
import { SignatureCollector, verifySignature } from '../../auth/signature.ts';
import { toHex } from '../../auth/sha256.ts';
import { TokenVerifier } from '../../auth/tokens.ts';
import {
  keepScreenOn,
  loadSetting,
  saveSetting,
  vibrate,
  VIBRATE_EMERGENCY,
  VIBRATE_NORMAL,
} from '../../platform/index.ts';
import { PackTranslator, type Translation } from '../../services/index.ts';
import { Inbox, type Announcement, type SignatureState } from './inbox.ts';

interface RxSettings {
  lang: CaptionLang;
  fontSize: 1 | 2 | 3;
  /** -1 = 自動偵測；否則為 CANDIDATES 的 index */
  band: number;
  platformMode: 'auto' | 'manual';
  manualPlatform: number;
}

/**
 * 依手機的偏好語言清單選第一個支援的字幕語言；都不支援時用英文
 * （看不懂中文的旅客，看得懂英文的機會比較大）。
 */
function detectInitialLang(): CaptionLang {
  if (typeof navigator === 'undefined') return 'zh';
  const prefs = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const tag of prefs) {
    const code = tag.toLowerCase().split('-')[0];
    if (isCaptionLang(code)) return code;
  }
  return 'en';
}

const DEFAULT_SETTINGS: RxSettings = {
  lang: detectInitialLang(),
  fontSize: 2,
  band: -1,
  platformMode: 'auto',
  manualPlatform: 1,
};

/** 超過這段時間沒有收到任何音訊（頁面在前景時），視為接收已中斷 */
const STALL_MS = 3000;

export default function RxPage() {
  return <WithData>{(d) => <Rx data={d} />}</WithData>;
}

interface InboxView {
  stationId: number | null;
  history: Announcement[];
  platform: number | null;
}

/** 車站相關提示：收到其他車站的廣播（可手動改收），或已改收新車站 */
interface StationNotice {
  kind: 'other-station' | 'switched';
  stationId: number;
}

/** 字幕：譯文＋這段文字實際的語言標記（BCP 47） */
type Caption = Translation & { lang: string };

/** 接收中斷的原因：no-audio = 音訊停止（系統暫停、DSP 停擺），恢復後自動消失；ended = 麥克風被收回，需重新開始 */
type Stall = 'no-audio' | 'ended' | null;

/**
 * 乘客版（build:passenger）只給一般乘客看：不顯示頻段、同步分數、成功／失敗次數等工程數據。
 * 開發模式與完整建置照常顯示，方便現場講解與 E2E 測試。
 */
const PASSENGER_ONLY = import.meta.env.VITE_APP === 'passenger';

const modeName = (c: ModemConfig, t: UiDict) => (c.ts === MODES.standard ? t.standard : t.stable);

/** 簡單的訂閱器：麥克風音量每 70 ms 更新一次，只讓音量條重繪，不必重繪整頁（含整份歷史紀錄） */
interface Emitter<T> {
  emit(v: T): void;
  subscribe(fn: (v: T) => void): () => void;
}
function createEmitter<T>(): Emitter<T> {
  const subs = new Set<(v: T) => void>();
  return {
    emit: (v) => subs.forEach((fn) => fn(v)),
    subscribe: (fn) => {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
  };
}

const BAR_MULTIPLIERS = [0.55, 0.85, 1.0, 0.78, 0.5];

/** 5 格環境音浪指示條（一般說話與環境音即可即時跳動） */
function MicMeter({ source }: { source: Emitter<number> }) {
  const [volume, setVolume] = useState(0);
  useEffect(() => source.subscribe(setVolume), [source]);
  // 將麥克風 RMS 轉換為 dBFS（-58 dB 安靜室內 → -18 dB 正常說話）
  const db = 20 * Math.log10(Math.max(volume, 1e-5));
  const micNorm = Math.min(1, Math.max(0, (db + 58) / 40));
  return (
    <div
      aria-hidden="true"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 3,
        height: 18,
        padding: '0 4px',
      }}
    >
      {BAR_MULTIPLIERS.map((mult, idx) => {
        const h = Math.round(4 + micNorm * mult * 14);
        return (
          <span
            key={idx}
            style={{
              width: 3,
              height: `${h}px`,
              borderRadius: 999,
              background: micNorm > 0.08 ? '#34d399' : '#475569',
              transition: 'height 0.08s ease-out, background-color 0.15s ease',
            }}
          />
        );
      })}
    </div>
  );
}

function Rx({ data }: { data: AppData }) {
  const [settings, setSettings] = useState<RxSettings>(() => {
    const s = loadSetting('rx', DEFAULT_SETTINGS);
    // 以前選台語、客語的人（已不提供）改用中文
    return isCaptionLang(s.lang) ? s : { ...s, lang: 'zh' };
  });
  const update = (patch: Partial<RxSettings>) =>
    setSettings((s) => {
      const n = { ...s, ...patch };
      saveSetting('rx', n);
      return n;
    });
  // 介面語言：中文 → 繁體中文；English、日本語、한국어 → 英文
  const uiLang = uiLangFor(settings.lang);
  const t = UI[uiLang];

  const [running, setRunning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [level, setLevel] = useState<LevelInfo | null>(null);
  const [locked, setLocked] = useState<ModemConfig | null>(null);
  const [latest, setLatest] = useState<Announcement | null>(null);
  const [flash, setFlash] = useState(0);
  const [emergency, setEmergency] = useState<Announcement | null>(null);
  const [packOutdated, setPackOutdated] = useState(false);
  const [notice, setNotice] = useState<StationNotice | null>(null);
  const [counts, setCounts] = useState({ ok: 0, fail: 0 });
  const [stall, setStall] = useState<Stall>(null);
  const [volume] = useState(() => createEmitter<number>());
  const emgId = useId();

  const [inbox] = useState(() => {
    const ib = new Inbox();
    ib.setPlatformMode(settings.platformMode, settings.manualPlatform);
    return ib;
  });
  const [view, setView] = useState<InboxView>({ stationId: null, history: [], platform: null });
  const refresh = useCallback(() => {
    const now = Date.now();
    inbox.expireSignatures(now);
    setView({
      stationId: inbox.stationId,
      history: [...inbox.history],
      platform: inbox.currentPlatform(now),
    });
  }, [inbox]);
  /** 防偽：時間槽令牌（收到就驗證）與緊急廣播的簽章片段 */
  const verifier = useMemo(() => new TokenVerifier(data.trust), [data.trust]);
  const [signatures] = useState(() => new SignatureCollector());
  /** 因為無法驗證而隱藏的一般廣播數 */
  const [hiddenUnverified, setHiddenUnverified] = useState(0);
  const pipeline = useRef<ReceiverPipeline | null>(null);
  const releaseWake = useRef<(() => void) | null>(null);
  /** 最近一次收到 DSP 狀態回報的時間（有音訊在跑、DSP 也正常時，約每 100 ms 一次） */
  const lastBeat = useRef(0);
  const stallRef = useRef<Stall>(null);
  const updateStall = useCallback((s: Stall) => {
    stallRef.current = s;
    setStall(s);
  }, []);

  // 接收中延後「有新版本時的自動重新整理」，避免字幕看到一半被打回初始畫面
  useHoldReload(running || starting);

  const setPlatformMode = (platformMode: 'auto' | 'manual', manualPlatform = settings.manualPlatform) => {
    inbox.setPlatformMode(platformMode, manualPlatform);
    update({ platformMode, manualPlatform });
    refresh();
  };

  useEffect(() => {
    const id = setInterval(refresh, 5000);
    return () => clearInterval(id);
  }, [refresh]);

  const station = data.stations.stations.find((s) => s.stationId === view.stationId);
  const translator = useMemo(() => new PackTranslator(data.pack, station), [data.pack, station]);
  const stationName = (id: number) => {
    const st = data.stations.stations.find((s) => s.stationId === id);
    return st ? st.name[settings.lang] || st.name.zh : `#${id}`;
  };

  /** 簽章收齊後驗證，更新對應緊急廣播的狀態 */
  const checkSignature = useCallback(
    async (stationId: number, done: { message: Uint8Array; signature: Uint8Array }) => {
      const key = data.trust.publicKey(stationId);
      const r = key ? await verifySignature(key, done.message, done.signature) : 'unsupported';
      const state: SignatureState = r === 'verified' ? 'verified' : r === 'failed' ? 'failed' : 'unavailable';
      const target = toHex(done.message);
      const match = (a: Announcement) =>
        a.msg.stationId === stationId && toHex(encodeMessage(a.msg)) === target;
      if (inbox.setSignature(match, state)) refresh();
    },
    [data.trust, inbox, refresh],
  );

  const onEvent = useCallback(
    (e: WorkerMessage | WorkerFailure) => {
      if (!e.ok) {
        setCounts((c) => ({ ...c, fail: c.fail + 1 }));
        return;
      }
      let pkt;
      try {
        pkt = decodePacket(e.payload);
      } catch (err) {
        if (err instanceof ProtocolError) setCounts((c) => ({ ...c, fail: c.fail + 1 }));
        return;
      }
      const now = Date.now();
      setCounts((c) => ({ ...c, ok: c.ok + 1 }));
      if (pkt.type === 'signature') {
        const done = signatures.addPart(pkt.stationId, pkt.seq, pkt.part, pkt.data, now);
        if (done) void checkSignature(pkt.stationId, done);
        return;
      }
      const msg = pkt;

      const tpl =
        msg.type === 'template' ? data.pack.templates.find((x) => x.id === msg.templateId) : undefined;
      if (msg.type === 'template' && isNewerPack(msg.packVersion, data.pack.packVersion))
        setPackOutdated(true);
      const emergencyMsg = tpl?.category === 'emergency';
      const verified = verifier.verify(msg.stationId, msg.token!, now).ok;
      const r = inbox.receive(
        msg,
        { quality: e.quality, fixed: e.fixed, combined: e.combined, emergency: emergencyMsg, verified },
        now,
      );
      if (r.status === 'new' && !verified && !emergencyMsg) setHiddenUnverified((n) => n + 1);
      if (emergencyMsg) {
        const done = signatures.addMessage(msg.stationId, msg.seq, Uint8Array.from(e.payload), now);
        if (done) void checkSignature(msg.stationId, done);
      }
      if (r.status === 'other-station') setNotice({ kind: 'other-station', stationId: msg.stationId });
      if (r.switchedFrom !== undefined) setNotice({ kind: 'switched', stationId: msg.stationId });
      if (r.status === 'new' && r.announcement?.shown) {
        setLatest(r.announcement);
        setFlash((f) => f + 1);
        if (emergencyMsg) {
          setEmergency(r.announcement);
          vibrate(VIBRATE_EMERGENCY);
        } else {
          vibrate(VIBRATE_NORMAL);
        }
      }
      refresh();
    },
    [data.pack, inbox, refresh, verifier, signatures, checkSignature],
  );

  /** 乘客手動改收另一個車站 */
  const switchStation = (stationId: number) => {
    inbox.switchStation(stationId, Date.now());
    setNotice({ kind: 'switched', stationId });
    refresh();
  };

  const start = async () => {
    if (pipeline.current) return; // 已在接收或正在啟動
    setError(null);
    updateStall(null);
    setStarting(true);
    const mode: RxMode =
      settings.band < 0 ? { kind: 'auto' } : { kind: 'manual', cfg: CANDIDATES[settings.band] };
    const p = new ReceiverPipeline({
      onEvent: (ev) => onEventRef.current(ev),
      onLevel: (l) => {
        lastBeat.current = Date.now();
        if (stallRef.current === 'no-audio') updateStall(null);
        // 乘客版不顯示同步分數：不必每 100 ms 重繪一次
        if (!PASSENGER_ONLY) setLevel(l);
      },
      onVolume: volume.emit,
      onLock: setLocked,
      onError: (m) => setError(m),
      onInterrupted: () => updateStall('ended'),
    });
    // 先記下來：等待麥克風權限的過程中離開頁面，卸載時才停得掉
    pipeline.current = p;
    try {
      await p.start(mode);
      setLocked(mode.kind === 'manual' ? mode.cfg : null);
      setRunning(true);
      const release = await keepScreenOn();
      // 取得螢幕常亮的過程中已經停止或離開頁面：立刻釋放
      if (pipeline.current === p) releaseWake.current = release;
      else release?.();
    } catch (e) {
      if (pipeline.current === p) pipeline.current = null;
      // 被停止（例如離開頁面）不是錯誤
      if (!(e instanceof PipelineStoppedError)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  const stop = async () => {
    const p = pipeline.current;
    pipeline.current = null;
    releaseWake.current?.();
    releaseWake.current = null;
    setRunning(false);
    setLevel(null);
    updateStall(null);
    await p?.stop();
  };

  const restart = async () => {
    await stop();
    await start();
  };

  useEffect(
    () => () => {
      void pipeline.current?.stop();
      pipeline.current = null;
      releaseWake.current?.();
      releaseWake.current = null;
    },
    [],
  );

  // 看門狗：頁面在前景、卻超過 STALL_MS 沒有任何音訊時，提示接收已中斷（音訊恢復後自動消失）
  useEffect(() => {
    if (!running) return;
    lastBeat.current = Date.now();
    // 背景時瀏覽器本來就可能暫停音訊；回到前景後重新計時，給管線一點時間恢復
    const onVis = () => {
      if (document.visibilityState === 'visible') lastBeat.current = Date.now();
    };
    document.addEventListener('visibilitychange', onVis);
    const id = setInterval(() => {
      if (document.visibilityState !== 'visible' || stallRef.current) return;
      if (Date.now() - lastBeat.current > STALL_MS) updateStall('no-audio');
    }, 1000);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [running, updateStall]);

  const onEventRef = useRef(onEvent);
  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);

  const curPlatform = view.platform;
  /** 翻譯成字幕；lang 是這段文字實際的語言（原文是中文；找不到模板時的提示用介面語言） */
  const render = useCallback(
    (a: Announcement): Caption => {
      const tr = translator.translate(a.msg, settings.lang);
      if (tr) return { ...tr, lang: LANG_TAGS[tr.original ? 'zh' : settings.lang] };
      return {
        text: a.msg.type === 'template' ? t.unknownTemplate(a.msg.templateId) : '',
        needsReview: false,
        original: false,
        lang: LANG_TAGS[uiLang],
      };
    },
    [translator, settings.lang, t, uiLang],
  );
  const bandText = locked
    ? `${t.locked} ${locked.f0 / 1000} kHz・${modeName(locked, t)}${locked.f0 === LOW_BAND_F0 ? `（${t.lowBand}）` : ''}`
    : t.scanning;

  const fontLabels: Record<1 | 2 | 3, string> = { 1: t.fontSmall, 2: t.fontMedium, 3: t.fontLarge };

  // 歷史紀錄最多 200 則：只在內容或語言改變時重新翻譯，不隨同步分數等狀態每 100 ms 重算
  /** 緊急廣播的驗證狀態說明；ok = 是否為可放心的狀態 */
  const authStatus = (a: Announcement): { text: string; ok: boolean } => {
    switch (a.signature) {
      case 'verified':
        return { text: t.authVerified, ok: true };
      case 'failed':
        return { text: t.authFailed, ok: false };
      case 'pending':
        return a.meta.verified
          ? { text: t.authPending, ok: true }
          : { text: t.authPendingUnverified, ok: false };
      default:
        if (a.meta.verified) return { text: t.authTokenOnly, ok: true };
        return { text: a.signature === 'unavailable' ? t.authUnavailable : t.authMissing, ok: false };
    }
  };
  /** latest／emergency 存的是收到當下的物件；簽章狀態更新後，從歷史紀錄取最新的 */
  const current = (a: Announcement) => view.history.find((x) => x.id === a.id) ?? a;

  const historyItems = useMemo(
    () =>
      view.history.map((a) => {
        const tr = render(a);
        return (
          <li key={a.id} data-testid="history-item" data-shown={a.shown}>
            {a.meta.emergency && <span className="badge emg">{t.emergency}</span>}
            {(a.signature === 'failed' || !(a.meta.verified || a.signature === 'verified')) && (
              <span className="badge unverified" data-testid="unverified-badge">
                {t.unverifiedBadge}
              </span>
            )}{' '}
            <span lang={tr.lang}>{tr.text}</span>
            <div className="small muted">
              {clock(a.at)}・{a.msg.platform === 0 ? t.allStation : t.platformN(a.msg.platform)}
            </div>
          </li>
        );
      }),
    [view.history, render, t],
  );

  return (
    <div className="rx" lang={LANG_TAGS[uiLang]}>
      <PageHead title={PASSENGER_ONLY ? t.titleCaptions : t.titlePassenger} />

      {/* 一鍵啟動卡片：乘客無需任何設定即可直接點擊接收 */}
      {!running ? (
        <div className="card stack">
          <div className="rx-start">
            <p>{t.startHint}</p>
            <img src={illust('mimi_sumasu_man2')} alt="" />
            <button className="big primary" onClick={start} disabled={starting} data-testid="start">
              {starting ? t.starting : t.start}
            </button>
          </div>
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
        </div>
      ) : (
        <div className="card stack">
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <div className="row" style={{ alignItems: 'center', gap: 10 }}>
              <span className="live">{t.listening}</span>
              <MicMeter source={volume} />
            </div>
            <button onClick={stop}>{t.stop}</button>
          </div>

          {/* 接收中的錯誤與中斷也要讓乘客看到，否則畫面看起來正常、其實什麼都收不到 */}
          {stall && (
            <div
              className="error row"
              role="alert"
              data-testid="stalled"
              style={{ justifyContent: 'space-between', alignItems: 'center' }}
            >
              <span>{t.stalled}</span>
              <button onClick={restart}>{t.restart}</button>
            </div>
          )}
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}

          <div className="status" aria-label={t.statusLabel} data-testid="status">
            <span data-testid="platform-status">
              <b>
                {settings.platformMode === 'auto'
                  ? t.platformAuto(curPlatform)
                  : t.platformManual(settings.manualPlatform)}
              </b>
            </span>
            <span>
              {t.station}：<b>{view.stationId !== null ? stationName(view.stationId) : t.unknownStation}</b>
            </span>
            {!PASSENGER_ONLY && (
              <span>
                {t.band}：<b data-testid="band">{bandText}</b>
              </span>
            )}
          </div>
          <p className="small muted" style={{ margin: 0 }}>
            {t.keepOpen}
          </p>
        </div>
      )}

      {/* 提示區保持在畫面上（內容改變時螢幕閱讀器才會朗讀） */}
      <div role="status" className="stack notices">
        {packOutdated && <div className="warn">{t.packOutdated}</div>}
        {data.trustError && <div className="warn">{t.trustUnavailable}</div>}
        {hiddenUnverified > 0 && (
          <div className="warn" data-testid="hidden-unverified">
            {t.unverifiedHidden(hiddenUnverified)}
          </div>
        )}
        {notice && (
          <div className="warn row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <span>
              {notice.kind === 'switched'
                ? t.switched(stationName(notice.stationId))
                : t.otherStation(stationName(notice.stationId))}
            </span>
            {notice.kind === 'other-station' && notice.stationId !== view.stationId && (
              <button onClick={() => switchStation(notice.stationId)}>
                {t.switchTo(stationName(notice.stationId))}
              </button>
            )}
          </div>
        )}
      </div>

      {/* 核心字幕看板：外層的 live region 固定不換（整個節點被換掉時，螢幕閱讀器可能不會朗讀），
          內層每則新廣播換一個 key，重新播放到站動畫 */}
      <section aria-live="polite" aria-atomic="true" aria-label={t.boardLabel}>
        <div key={flash} className={`board fs-${settings.fontSize} ${flash ? 'flash' : ''}`}>
          {latest ? (
            (() => {
              const a = current(latest);
              const tr = render(a);
              const p = a.msg.platform;
              const auth = a.meta.emergency ? authStatus(a) : null;
              return (
                <>
                  <div className="bar">
                    <span className="plat">{p === 0 ? t.allStation : <b>{p}</b>}</span>
                    <span className="label">{p === 0 ? t.latest : `${t.platform}・${t.latest}`}</span>
                    <time>{clock(latest.at)}</time>
                  </div>
                  {/* 看板只留時間與月台（上方 bar），不顯示糾錯數、合併、待校對等技術資訊 */}
                  <div className="body">
                    <div className="text" data-testid="board-text" lang={tr.lang}>
                      {tr.text}
                    </div>
                    {auth && (
                      <div className={`auth small ${auth.ok ? 'ok' : 'warn-text'}`} data-testid="board-auth">
                        {auth.text}
                      </div>
                    )}
                  </div>
                </>
              );
            })()
          ) : (
            <>
              <div className="bar">
                <span className="label">{t.latest}</span>
              </div>
              <div className="body">
                <div className="text idle">{t.waiting.replace(/…$/, '')}</div>
              </div>
            </>
          )}
        </div>
      </section>

      {/* 手機友善的語言列（4 種字幕語言）＋ 字級控制列 */}
      <div className="card stack" style={{ marginTop: 14, padding: '12px 14px', gap: 10 }}>
        <div
          role="group"
          aria-label={t.language}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(4, 1fr)',
            gap: 6,
          }}
        >
          {CAPTION_LANGS.map((l) => (
            <button
              key={l}
              aria-pressed={settings.lang === l}
              onClick={() => update({ lang: l })}
              lang={LANG_TAGS[l]}
              style={{ width: '100%', textAlign: 'center', padding: '8px 4px' }}
            >
              {LANG_LABELS[l]}
            </button>
          ))}
        </div>
        <div
          role="group"
          aria-label={t.fontSize}
          className="row"
          style={{ justifyContent: 'space-between', alignItems: 'center' }}
        >
          <span className="small muted">{t.fontSize}</span>
          <div className="row" style={{ gap: 6 }}>
            {([1, 2, 3] as const).map((s) => (
              <button
                key={s}
                aria-pressed={settings.fontSize === s}
                onClick={() => update({ fontSize: s })}
                style={{ minWidth: 58 }}
              >
                {fontLabels[s]}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 折疊式進階設定 */}
      <details className="card" style={{ marginTop: 14 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 700 }}>{t.advancedTitle}</summary>
        <div className="stack" style={{ marginTop: 12 }}>
          {running && !PASSENGER_ONLY && (
            <div className="status">
              <span>
                {t.sync}：<b>{(level?.score ?? 0).toFixed(2)}</b>
              </span>
              <span>
                <b>{t.okFail(counts.ok, counts.fail)}</b>
              </span>
            </div>
          )}

          {!running && !PASSENGER_ONLY && (
            <label className="field">
              {t.mode}
              <select value={settings.band} onChange={(e) => update({ band: Number(e.target.value) })}>
                <option value={-1}>{t.auto}</option>
                {CANDIDATES.map((c, i) => (
                  <option key={i} value={i}>
                    {c.f0 / 1000} kHz・{modeName(c, t)}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div role="group" aria-label={t.manualPlatformLabel} className="row">
            <strong>{t.manualPlatformLabel}：</strong>
            <button aria-pressed={settings.platformMode === 'auto'} onClick={() => setPlatformMode('auto')}>
              {t.autoPlatform}
            </button>
            {Array.from({ length: station?.platforms ?? 2 }, (_, i) => i + 1).map((p) => (
              <button
                key={p}
                aria-pressed={settings.platformMode === 'manual' && settings.manualPlatform === p}
                onClick={() => setPlatformMode('manual', p)}
              >
                {t.platformN(p)}
              </button>
            ))}
          </div>
        </div>
      </details>

      <section className="card" aria-label={t.history}>
        <h2>{t.history}</h2>
        {view.history.length === 0 ? (
          <p className="small muted" style={{ margin: 0 }}>
            {t.noHistory}
          </p>
        ) : (
          <ol className="log" reversed>
            {historyItems}
          </ol>
        )}
      </section>

      {emergency &&
        (() => {
          const a = current(emergency);
          const tr = render(a);
          const auth = authStatus(a);
          return (
            <div
              className="emergency"
              role="alertdialog"
              aria-modal="true"
              aria-live="assertive"
              aria-labelledby={`${emgId}-title`}
              aria-describedby={`${emgId}-text`}
              data-testid="emergency"
            >
              <div className="title" id={`${emgId}-title`}>
                ⚠ {t.emergency}
              </div>
              <div className="text" id={`${emgId}-text`} lang={tr.lang}>
                {tr.text}
              </div>
              {/* 驗證狀態不放進 aria-describedby：朗讀先唸內容，驗證狀態變化時由 live region 補充 */}
              <div className={`auth ${auth.ok ? 'ok' : 'bad'}`} data-testid="auth-status" aria-live="polite">
                {auth.text}
              </div>
              <button onClick={() => setEmergency(null)} autoFocus>
                {t.acknowledge}
              </button>
            </div>
          );
        })()}
    </div>
  );
}
