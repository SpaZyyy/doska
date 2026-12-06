import { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './index.css';

const Page = window.location.pathname.replace(/\/+$/, '') === '/admin'
  ? lazy(() => import('./components/AdminPanel'))
  : App;

createRoot(document.getElementById('root')!).render(
  <Suspense fallback={<p className="p-5 text-sm" role="status">Загрузка…</p>}>
    <Page />
  </Suspense>
);
