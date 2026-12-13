import { memo } from 'react';
import { Link, useLocation } from 'react-router-dom';

interface HeaderProps {
  needsReviewCount: number;
  favoriteCount: number;
  onOpenSettings: () => void;
}

function Header({
  needsReviewCount,
  favoriteCount,
  onOpenSettings,
}: HeaderProps) {
  const { pathname } = useLocation();

  const navLinkClass = (active: boolean) =>
    `inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-semibold transition-colors ${
      active
        ? 'bg-indigo-600 text-white shadow-sm'
        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
    }`;

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <div className="flex items-center gap-3">
          <Link to="/" className="flex items-center gap-2.5 text-slate-900">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-600 text-sm font-bold text-white shadow-sm">
              Q
            </span>
            <div>
              <span className="block text-base font-bold leading-tight">線上題庫練習系統</span>
              <span className="hidden text-[11px] text-slate-500 sm:block">
                100% 純靜態瀏覽器端執行 · 紀錄儲存於本機
              </span>
            </div>
          </Link>
        </div>

        <nav className="flex flex-wrap items-center gap-1.5 sm:gap-2" aria-label="主導覽列">
          <Link to="/" className={navLinkClass(pathname === '/' || pathname === '/quiz')}>
            練習大廳
          </Link>
          <Link to="/review" className={navLinkClass(pathname === '/review')}>
            <span>錯題本與最愛</span>
            {needsReviewCount > 0 && (
              <span
                className={`rounded-full px-1.5 py-0.5 text-[11px] font-bold ${
                  pathname === '/review'
                    ? 'bg-white/20 text-white'
                    : 'bg-amber-100 text-amber-800'
                }`}
              >
                {needsReviewCount}
              </span>
            )}
          </Link>

          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50"
            title={`已收藏 ${favoriteCount} 題 · 管理與備份個人紀錄`}
          >
            紀錄與設定
          </button>
        </nav>
      </div>
    </header>
  );
}

export default memo(Header);
