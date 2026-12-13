/**
 * 接收端音訊管線（主執行緒）：
 *   麥克風 → AudioWorklet 擷取（不支援時退回 ScriptProcessor）→ DSP Web Worker 解調 → 回呼。
 * 主執行緒只負責轉送樣本與計算環境音量，不做任何 Goertzel／FFT。
 *
 * 中斷處理：麥克風被其他 App 佔用或權限被收回時回報 onInterrupted；
 * 回到前景、或 AudioContext 被系統暫停（iPhone 來電等）時自動嘗試恢復。
 */
import { openMicrophone } from '../platform/index.ts';
import type { RxOptions } from '../modem/config.ts';
import type {
  FeatureRow,
  FromWorker,
  LevelInfo,
  RxMode,
  ToWorker,
  WorkerFailure,
  WorkerMessage,
} from './protocol.ts';
import workletUrl from './capture.worklet.ts?worker&url';
import DspWorker from './dsp.worker.ts?worker';

export interface PipelineCallbacks {
  onEvent(e: WorkerMessage | WorkerFailure): void;
  onLevel?(l: LevelInfo): void;
  onLock?(cfg: LevelInfo['locked']): void;
  onVolume?(rms: number): void;
  onError?(message: string): void;
  /** 麥克風串流結束（被其他 App 佔用、權限被收回、耳機拔除等），需要重新開始接收 */
  onInterrupted?(): void;
}

/** start() 還沒完成就呼叫了 stop()：已取得的資源都已釋放，呼叫端不需要顯示錯誤 */
export class PipelineStoppedError extends Error {
  constructor() {
    super('接收已停止');
  }
}

export class ReceiverPipeline {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private worker: Worker | null = null;
  private node: AudioNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private featureWaiter:
    ((r: { rows: FeatureRow[]; decoded: (WorkerMessage | WorkerFailure)[] }) => void) | null = null;
  /** 每次 stop() 加一；start() 進行中發現它變了，就放棄並釋放已取得的資源 */
  private generation = 0;
  private starting = false;
  /** 使用的擷取方式 */
  captureKind: 'worklet' | 'script-processor' | null = null;
  sampleRate = 0;

  constructor(private readonly cb: PipelineCallbacks) {}

  get running(): boolean {
    return this.ctx !== null && !this.starting;
  }

  /**
   * 開始接收（必須由使用者手勢觸發）。
   * @throws PipelineStoppedError 過程中被 stop()（例如使用者在權限視窗出現時離開頁面）
   */
  async start(mode: RxMode, opts?: Partial<RxOptions>): Promise<void> {
    if (this.ctx || this.starting) return;
    this.starting = true;
    const gen = this.generation;
    const check = () => {
      if (gen !== this.generation) throw new PipelineStoppedError();
    };
    try {
      const stream = await openMicrophone();
      this.stream = stream;
      check();
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      this.ctx = ctx;
      this.sampleRate = ctx.sampleRate;
      const worker = new DspWorker();
      this.worker = worker;
      worker.onmessage = (e: MessageEvent<FromWorker>) => this.handle(e.data);
      worker.onerror = (e) => this.cb.onError?.(`DSP Worker 錯誤：${e.message}`);
      this.send({ type: 'init', fs: ctx.sampleRate, mode, opts });
      this.source = ctx.createMediaStreamSource(stream);

      let lastVolAt = 0;
      const forward = (data: Float32Array) => {
        if (this.cb.onVolume && data.length > 0) {
          const now = performance.now();
          if (now - lastVolAt >= 70) {
            lastVolAt = now;
            let sum = 0;
            for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
            this.cb.onVolume(Math.sqrt(sum / data.length));
          }
        }
        this.worker?.postMessage({ type: 'samples', data } satisfies ToWorker, [data.buffer]);
      };

      if (ctx.audioWorklet) {
        await ctx.audioWorklet.addModule(workletUrl);
        check();
        const node = new AudioWorkletNode(ctx, 'hb-capture', { numberOfInputs: 1, numberOfOutputs: 0 });
        node.port.onmessage = (e: MessageEvent<Float32Array>) => forward(e.data);
        this.source.connect(node);
        this.node = node;
        this.captureKind = 'worklet';
      } else {
        // 舊瀏覽器：ScriptProcessor（已被標為過時，但仍可用）
        const sp = ctx.createScriptProcessor(4096, 1, 1);
        sp.onaudioprocess = (e) => forward(Float32Array.from(e.inputBuffer.getChannelData(0)));
        this.source.connect(sp);
        sp.connect(ctx.destination); // 部分瀏覽器要連到輸出才會觸發；輸出為靜音
        this.node = sp;
        this.captureKind = 'script-processor';
      }
      if (ctx.state === 'suspended') await ctx.resume();
      check();

      // 麥克風被搶走或權限被收回：自己呼叫 track.stop() 不會觸發 ended，所以這裡只會收到外部造成的中斷
      for (const t of stream.getAudioTracks()) t.addEventListener('ended', this.onTrackEnded);
      // 系統暫停音訊（iPhone 來電、Siri、切到背景）後，回到前景時自動恢復
      ctx.addEventListener('statechange', this.resume);
      document.addEventListener('visibilitychange', this.resume);
    } catch (e) {
      await this.release();
      // 被 stop() 打斷時，addModule 等呼叫可能因 AudioContext 已關閉而丟出別的錯誤：一律當成「已停止」
      throw gen !== this.generation ? new PipelineStoppedError() : e;
    } finally {
      this.starting = false;
    }
  }

  /** 停止接收並釋放麥克風（start() 進行中呼叫也可以，start() 會丟出 PipelineStoppedError） */
  async stop(): Promise<void> {
    this.generation++;
    await this.release();
  }

  private readonly onTrackEnded = () => {
    if (this.ctx) this.cb.onInterrupted?.();
  };

  /** 頁面在前景、AudioContext 卻不是 running（被系統暫停或中斷）時嘗試恢復 */
  private readonly resume = () => {
    const ctx = this.ctx;
    if (!ctx || this.starting || document.visibilityState !== 'visible') return;
    if (ctx.state !== 'running' && ctx.state !== 'closed') void ctx.resume().catch(() => {});
  };

  /** 釋放所有資源（可重複呼叫） */
  private async release(): Promise<void> {
    document.removeEventListener('visibilitychange', this.resume);
    const ctx = this.ctx;
    const stream = this.stream;
    this.ctx = null;
    this.stream = null;
    ctx?.removeEventListener('statechange', this.resume);
    this.source?.disconnect();
    this.node?.disconnect();
    stream?.getTracks().forEach((t) => {
      t.removeEventListener('ended', this.onTrackEnded);
      t.stop();
    });
    this.worker?.terminate();
    this.worker = null;
    this.node = null;
    this.source = null;
    this.captureKind = null;
    // 等著拿頻道特徵的呼叫端不要永遠卡住
    this.featureWaiter?.({ rows: [], decoded: [] });
    this.featureWaiter = null;
    await ctx?.close().catch(() => {});
  }

  /**
   * 建立接在麥克風上的 AnalyserNode（診斷頁的即時頻譜顯示用；瀏覽器原生 FFT，不佔用 DSP Worker）。
   */
  createAnalyser(fftSize = 8192): AnalyserNode | null {
    if (!this.ctx || !this.source) return null;
    const a = this.ctx.createAnalyser();
    a.fftSize = fftSize;
    a.smoothingTimeConstant = 0.2;
    a.minDecibels = -140;
    a.maxDecibels = -10;
    this.source.connect(a);
    return a;
  }

  /** 開關「頻道特徵」記錄 */
  setFeatures(on: boolean): void {
    this.send({ type: 'features', on });
  }

  /** 取出記錄的頻道特徵（不含任何原始音訊） */
  dumpFeatures(): Promise<{ rows: FeatureRow[]; decoded: (WorkerMessage | WorkerFailure)[] }> {
    return new Promise((resolve) => {
      if (!this.worker) return resolve({ rows: [], decoded: [] });
      this.featureWaiter = resolve;
      this.send({ type: 'dumpFeatures' });
    });
  }

  private send(m: ToWorker): void {
    this.worker?.postMessage(m);
  }

  private handle(m: FromWorker): void {
    switch (m.type) {
      case 'event':
        this.cb.onEvent(m.event);
        break;
      case 'level':
        this.cb.onLevel?.(m.level);
        break;
      case 'lock':
        this.cb.onLock?.(m.cfg);
        break;
      case 'features':
        this.featureWaiter?.({ rows: m.rows, decoded: m.decoded });
        this.featureWaiter = null;
        break;
      case 'error':
        this.cb.onError?.(m.message);
        break;
    }
  }
}
