import { lazy, Suspense } from 'react';
import { DataProvider } from './app/data.tsx';
import { useRoute } from './app/ui.tsx';

/**
 * 建置目標：
 *   VITE_APP=passenger → 只有乘客端（手機），沒有任何站務入口
 *   VITE_APP=station   → 只有站務端（筆電）：發送廣播／模板管理／硬體診斷
 *   未設定             → 開發用，首頁與全部頁面都在
 * 用不到的頁面換成 Empty，建置時整個 chunk 會被 tree-shake 掉。
 */
const APP = import.meta.env.VITE_APP as 'passenger' | 'station' | undefined;

const Empty = () => null;
const Home = APP ? Empty : lazy(() => import('./features/home/Home.tsx'));
const RxPage = APP === 'station' ? Empty : lazy(() => import('./features/rx/RxPage.tsx'));
const StationPage = APP === 'passenger' ? Empty : lazy(() => import('./features/station/StationPage.tsx'));
const AdminPage = APP === 'passenger' ? Empty : lazy(() => import('./features/admin/AdminPage.tsx'));
const LabPage = APP === 'passenger' ? Empty : lazy(() => import('./features/lab/LabPage.tsx'));

const ALL_NAV = [
  ['/', '首頁'],
  ['/rx', '乘客'],
  ['/station', '站務端'],
  ['/admin', '模板管理'],
  ['/lab', '硬體診斷'],
] as const;

const STATION_NAV = [
  ['/station', '發送廣播'],
  ['/admin', '模板管理'],
  ['/lab', '硬體診斷'],
] as const;

const NAV: readonly (readonly [string, string])[] =
  APP === 'passenger' ? [] : APP === 'station' ? STATION_NAV : ALL_NAV;

/** 乘客版一律顯示乘客端；站務版沒有首頁與乘客端，預設進發送廣播 */
function resolveRoute(raw: string): string {
  if (APP === 'passenger') return '/rx';
  if (APP === 'station' && (raw === '/' || raw === '/rx')) return '/station';
  return raw;
}

export default function App() {
  const route = resolveRoute(useRoute());
  const page =
    route === '/rx' ? (
      <RxPage />
    ) : route === '/station' ? (
      <StationPage />
    ) : route === '/admin' ? (
      <AdminPage />
    ) : route === '/lab' ? (
      <LabPage />
    ) : (
      <Home />
    );
  return (
    <DataProvider>
      <a className="skip" href="#content">
        跳到主要內容
      </a>
      <header className="top">
        <div className="inner">
          <a className="logo" href={APP === 'station' ? '#/station' : '#/'}>
            <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="" />
            {APP === 'station' ? '聽見廣播・站務' : '聽見廣播'}
          </a>
          {NAV.length > 0 && (
            <nav aria-label="主選單">
              {NAV.map(([path, label]) => (
                <a key={path} href={`#${path}`} aria-current={route === path ? 'page' : undefined}>
                  {label}
                </a>
              ))}
            </nav>
          )}
        </div>
      </header>
      <main id="content">
        <Suspense fallback={<p role="status">載入中…</p>}>{page}</Suspense>
      </main>
    </DataProvider>
  );
}
