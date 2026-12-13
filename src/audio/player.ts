/**
 * 站務端播放器：雙聲道對應月台、播放佇列（同一時間只播一則）、播放前洩漏檢查、WAV 匯出。
 *
 * 一次廣播的流程：
 *   1. 叮咚提示音（可關閉）＋第一次高頻訊號，送到目標聲道
 *   2. speechSynthesis 唸出中文廣播（可關閉；TTS 無法指定聲道）
 *   3. 重送次數 2 時，再送一次相同 seq 的高頻訊號（語音關閉時兩次間隔 1 秒）
 *
 * 緊急廣播插隊：排在所有一般廣播前面，並立刻中斷正在播放的一般廣播。
 *
 * 防偽：播放前才呼叫 job.prepare() 加上播出時間的令牌；緊急廣播的簽章片段緊接在第一次訊息後面送出。
 */
import type { AuthenticatedFrames } from '../auth/station.ts';
import type { ModemConfig } from '../modem/config.ts';
import { synthesize } from '../modem/fsk.ts';
import { checkLeakage, type LeakageReport } from '../modem/leakage.ts';
import { cancelSpeech, speak, type SpeakResult } from '../platform/index.ts';
import { chime, encodeWav, limitPeak, mixInto, type Route, type Stereo } from './signals.ts';

export interface BroadcastJob {
  id: number;
  /** 顯示用標題 */
  label: string;
  payload: Uint8Array;
  route: Route;
  cfg: ModemConfig;
  amp: number;
  chime: boolean;
  /** 要唸的中文；null = 不唸 */
  speech: string | null;
  /** 高頻訊號送幾次（1 或 2） */
  repeats: number;
  /** 靜音模式：只送高頻，不播任何可聽見的聲音 */
  silent: boolean;
  /** 緊急廣播：插隊並中斷正在播放的一般廣播 */
  emergency: boolean;
  /** 播放前產生實際送出的封包（加上令牌與簽章）；沒有時直接送 payload */
  prepare?: () => Promise<AuthenticatedFrames>;
}

export type Phase = 'signal' | 'speech' | 'gap' | 'repeat';

export interface PlayerState {
  queue: BroadcastJob[];
  current: { job: BroadcastJob; phase: Phase; progress: number } | null;
  /** 最近一次的洩漏檢查結果 */
  leakage: LeakageReport | null;
  /** 最近一次的提示（例如找不到中文語音） */
  notice: string | null;
}

/** 產生並檢查高頻訊號；洩漏超過門檻時丟出錯誤，不得播放 */
export function buildSignal(
  job: BroadcastJob,
  fs: number,
  payload: Uint8Array = job.payload,
): { signal: Float32Array; leakage: LeakageReport } {
  const signal = synthesize(payload, job.cfg, fs, job.amp);
  const leakage = checkLeakage(signal, fs, job.cfg.f0);
  // 最高原則「不打擾聽得到的人」：洩漏超過門檻一律拒絕播放（不可停用）
  if (!leakage.pass) throw new LeakageError(leakage);
  return { signal, leakage };
}

/** 封包之間的間隔（秒） */
const FRAME_GAP_S = 0.25;

/** 訊息與簽章片段依序接成一段訊號（每段都做洩漏檢查）；回傳訊息本身的訊號與整段訊號 */
function buildFrames(
  job: BroadcastJob,
  fs: number,
  frames: AuthenticatedFrames,
): { message: Float32Array; all: Float32Array; leakage: LeakageReport } {
  const first = buildSignal(job, fs, frames.payload);
  const parts = [first.signal];
  for (const f of frames.signatureFrames) {
    parts.push(new Float32Array(Math.round(fs * FRAME_GAP_S)));
    parts.push(buildSignal(job, fs, f).signal);
  }
  const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return { message: first.signal, all, leakage: first.leakage };
}

export class LeakageError extends Error {
  constructor(readonly report: LeakageReport) {
    super(`低頻洩漏超過門檻，已停止播放：${report.reasons.join('；')}`);
  }
}

/** 播放被中止（手動停止，或被緊急廣播中斷）；不是錯誤，只記在廣播紀錄 */
export class PlaybackAborted extends Error {}

/**
 * 依優先順序把廣播放進佇列（回傳新佇列，不修改原陣列）：
 * 緊急廣播排在所有一般廣播前面，緊急廣播彼此之間、一般廣播彼此之間都維持先來後到。
 */
export function insertByPriority(queue: readonly BroadcastJob[], job: BroadcastJob): BroadcastJob[] {
  const out = queue.slice();
  if (!job.emergency) {
    out.push(job);
    return out;
  }
  const i = out.findIndex((j) => !j.emergency);
  if (i < 0) out.push(job);
  else out.splice(i, 0, job);
  return out;
}

/**
 * 把整則廣播（不含 TTS）組成雙聲道，供下載 WAV。
 * frames：已加上令牌（與簽章）的封包；令牌只在產生後約 90 秒內有效，下載的 WAV 過了就會驗證失敗。
 */
export function renderBroadcastWav(
  job: BroadcastJob,
  fs = 48000,
  frames: AuthenticatedFrames = { payload: job.payload, signatureFrames: [] },
): Uint8Array {
  const { message, all } = buildFrames(job, fs, frames);
  let st: Stereo | null = null;
  if (job.chime && !job.silent) st = mixInto(st, chime(fs), job.route, 0);
  st = mixInto(st, all, job.route, 0);
  if (job.repeats > 1) {
    const start = st.left.length + fs; // 間隔 1 秒
    st = mixInto(st, message, job.route, start);
  }
  limitPeak(st);
  const tail = Math.round(fs * 0.3);
  return encodeWav([padEnd(st.left, tail), padEnd(st.right, tail)], fs);
}

const padEnd = (x: Float32Array, n: number) => {
  const o = new Float32Array(x.length + n);
  o.set(x);
  return o;
};

/** 可被中止的等待 */
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

/**
 * 播放佇列。同一時間只播一則，避免兩個月台的訊號互相干擾。
 */
export class BroadcastPlayer {
  private ctx: AudioContext | null = null;
  private queue: BroadcastJob[] = [];
  private current: PlayerState['current'] = null;
  private leakage: LeakageReport | null = null;
  private notice: string | null = null;
  private busy = false;
  /** 目前這則廣播的中止控制；abortReason 是寫進廣播紀錄的原因 */
  private controller: AbortController | null = null;
  private abortReason: string | null = null;
  private disposed = false;

  constructor(
    private readonly onChange: (s: PlayerState) => void,
    private readonly onDone: (job: BroadcastJob, error?: Error) => void,
  ) {}

  /** 取得（或建立）AudioContext；第一次必須在使用者手勢中呼叫 */
  audio(): AudioContext {
    if (!this.ctx) this.ctx = new AudioContext({ latencyHint: 'playback' });
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }

  get state(): PlayerState {
    return { queue: [...this.queue], current: this.current, leakage: this.leakage, notice: this.notice };
  }

  /** 加入佇列；緊急廣播插到所有一般廣播前面，並中斷正在播放的一般廣播 */
  enqueue(job: BroadcastJob): void {
    if (this.disposed) return;
    this.audio();
    this.queue = insertByPriority(this.queue, job);
    if (job.emergency && this.current && !this.current.job.emergency) this.abortCurrent('已被緊急廣播中斷');
    this.emit();
    void this.pump();
  }

  /** 從佇列移除尚未播放的廣播 */
  remove(id: number): void {
    this.queue = this.queue.filter((j) => j.id !== id);
    this.emit();
  }

  /** 停止目前播放並清空佇列 */
  stopAll(): void {
    this.queue = [];
    this.abortCurrent('已手動停止');
    cancelSpeech();
    this.emit();
  }

  /** 停止一切並關閉 AudioContext（離開站務頁時呼叫，避免每次進出都留下一個 AudioContext） */
  dispose(): void {
    this.disposed = true;
    this.stopAll();
    const ctx = this.ctx;
    this.ctx = null;
    void ctx?.close().catch(() => {});
  }

  /** 中止目前這則廣播（音訊、語音、間隔等待都會立刻結束） */
  private abortCurrent(reason: string): void {
    if (!this.controller || this.controller.signal.aborted) return;
    this.abortReason = reason;
    this.controller.abort();
  }

  /**
   * 播放一段雙聲道音訊並等它結束（或被中止）；過程中回報進度。
   * 播放前會限制峰值，避免叮咚聲＋高頻訊號相加後削波。
   */
  async playStereo(st: Stereo, signal: AbortSignal, onProgress?: (p: number) => void): Promise<void> {
    if (signal.aborted) return;
    limitPeak(st);
    const ctx = this.audio();
    const buf = ctx.createBuffer(2, st.left.length, ctx.sampleRate);
    buf.copyToChannel(st.left as Float32Array<ArrayBuffer>, 0);
    buf.copyToChannel(st.right as Float32Array<ArrayBuffer>, 1);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const t0 = ctx.currentTime;
    const dur = buf.duration;
    await new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const timer = setInterval(() => onProgress?.(Math.min(1, (ctx.currentTime - t0) / dur)), 100);
      // 中止時不等 ended 事件（AudioContext 接著被關閉時 ended 可能永遠不會來）
      const onAbort = () => {
        try {
          src.stop();
        } catch {
          /* 已停止 */
        }
        finish();
      };
      src.onended = () => {
        src.disconnect();
        finish();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      src.start();
    });
  }

  private emit(): void {
    this.onChange(this.state);
  }

  private setPhase(job: BroadcastJob, phase: Phase, progress: number): void {
    this.current = { job, phase, progress };
    this.emit();
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length && !this.disposed) {
      const job = this.queue.shift()!;
      const ctrl = new AbortController();
      this.controller = ctrl;
      this.abortReason = null;
      this.notice = null;
      try {
        await this.playJob(job, ctrl.signal);
        if (ctrl.signal.aborted) this.onDone(job, new PlaybackAborted(this.abortReason ?? '已停止'));
        else this.onDone(job);
      } catch (e) {
        this.onDone(job, e instanceof Error ? e : new Error(String(e)));
      }
      this.controller = null;
      this.current = null;
      this.emit();
    }
    this.busy = false;
  }

  private async playJob(job: BroadcastJob, signal: AbortSignal): Promise<void> {
    const ctx = this.audio();
    const fs = ctx.sampleRate;
    const frames = job.prepare ? await job.prepare() : { payload: job.payload, signatureFrames: [] };
    if (signal.aborted) return;
    let built: ReturnType<typeof buildFrames>;
    try {
      built = buildFrames(job, fs, frames);
    } catch (e) {
      if (e instanceof LeakageError) this.leakage = e.report;
      throw e;
    }
    this.leakage = built.leakage;
    const hf = built.message;
    // 1. 叮咚＋第一次高頻訊號（緊急廣播後面接著簽章片段）
    let st = mixInto(null, built.all, job.route, 0);
    if (job.chime && !job.silent) st = mixInto(st, chime(fs), job.route, 0);
    this.setPhase(job, 'signal', 0);
    await this.playStereo(st, signal, (p) => this.setPhase(job, 'signal', p));
    if (signal.aborted) return;
    // 2. 語音廣播
    let spoke = false;
    if (job.speech && !job.silent) {
      this.setPhase(job, 'speech', 0);
      const r: SpeakResult = await speak(job.speech, 'zh-TW', signal);
      spoke = r === 'done';
      if (r === 'no-voice') this.notice = '找不到中文（zh-TW）語音，已略過語音廣播';
      else if (r === 'unsupported') this.notice = '這個瀏覽器不支援語音合成，已略過語音廣播';
      if (signal.aborted) return;
    }
    // 3. 重送
    if (job.repeats < 2) return;
    if (!spoke) {
      this.setPhase(job, 'gap', 0);
      await sleep(1000, signal);
      if (signal.aborted) return;
    }
    this.setPhase(job, 'repeat', 0);
    await this.playStereo(mixInto(null, hf, job.route, 0), signal, (p) => this.setPhase(job, 'repeat', p));
  }
}
