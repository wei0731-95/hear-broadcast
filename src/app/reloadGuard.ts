/**
 * 延後「有新版本時的自動重新整理」。
 *
 * vite-plugin-pwa 的 autoUpdate 模式在新版 Service Worker 啟用時，預設會直接 window.location.reload()。
 * 部署新版後，手機第一次開頁的那幾秒內如果已經按下「開始接收」，或站務端正在播廣播，
 * 頁面就會被打回初始畫面。正在接收／播放的頁面先 hold()，全部釋放後才重新整理。
 */
export interface ReloadGuard {
  /** 暫停自動重新整理；回傳釋放函式（重複呼叫只算一次） */
  hold(): () => void;
  /** 有新版本：沒有人 hold 就立刻重新整理，否則等全部釋放後再重新整理 */
  request(): void;
  /** 是否有延後中的重新整理 */
  readonly pending: boolean;
}

export function createReloadGuard(reload: () => void): ReloadGuard {
  let holds = 0;
  let pending = false;
  const fire = () => {
    pending = false;
    reload();
  };
  return {
    hold() {
      holds++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds--;
        if (holds === 0 && pending) fire();
      };
    },
    request() {
      if (holds === 0) fire();
      else pending = true;
    },
    get pending() {
      return pending;
    },
  };
}

/** 全站共用的實例（main.tsx 把它交給 registerSW 的 onNeedReload） */
export const reloadGuard = createReloadGuard(() => window.location.reload());
