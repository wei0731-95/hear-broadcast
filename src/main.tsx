import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import { reloadGuard } from './app/reloadGuard.ts';
import '@fontsource/huninn/400.css';
import './styles.css';

// PWA：離線快取網頁與模板資料。
// 有新版本時預設會立刻重新整理；正在接收或播放廣播的頁面改成等結束後再重新整理（見 reloadGuard）
if ('serviceWorker' in navigator && import.meta.env.PROD)
  registerSW({ immediate: true, onNeedReload: () => reloadGuard.request() });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
