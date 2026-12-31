import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { LuMonitorDown } from 'react-icons/lu';
import styles from './Navigation.module.css';
import { useTheme } from '../context/ThemeContext';
import { NAV_CATEGORIES, getMenuColumns, getMobileToolGroups, getToolTint } from '../data/tools';
import { isDesktop } from '../lib/desktop';
import Logo from './Logo';
import SupportLink from './tool/SupportQR';

const SunIcon = () => (
  <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
  </svg>
);
const MoonIcon = () => (
  <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
  </svg>
);
const Chevron = ({ open }) => (
  <svg
    className={`h-4 w-4 ml-1 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
  >
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
  </svg>
);

const IconChip = ({ children, tint }) => (
  <span
    className={`w-7 h-7 shrink-0 rounded-md flex items-center justify-center p-1.5 ${
      tint || 'bg-purple-100 dark:bg-purple-900/50 text-purple-600 dark:text-purple-300'
    }`}
  >
    {children}
  </span>
);

const MegaMenu = ({ columns, onNavigate }) => {
  const total = columns.reduce((n, c) => n + c.tools.length, 0);
  const cols = total <= 8 ? 2 : total <= 16 ? 3 : 4;
  let running = 0;

  // Centred under its button, then nudged sideways so a wide panel never
  // opens past the edge of a small laptop screen.
  const panel = useRef(null);
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => {
    const { left, right } = panel.current.getBoundingClientRect();
    const edge = 16;
    const screen = document.documentElement.clientWidth;
    if (left < edge) setShift(edge - left);
    else if (right > screen - edge) setShift(Math.max(edge - left, screen - edge - right));
  }, []);

  return (
    <div ref={panel} style={{ marginLeft: shift }} className="absolute top-full left-1/2 -translate-x-1/2 pt-3 z-40">
      <div
        className={`${styles.menuPanel} bg-white dark:bg-gray-800 rounded-xl shadow-2xl ring-1 ring-black/5 dark:ring-white/10 p-4`}
      >
        <div
          style={{ columnCount: cols, columnGap: '1.5rem', width: `${cols * 210}px`, maxWidth: 'calc(100vw - 2rem)' }}
        >
          {columns.map((col) => (
            <div key={col.title} className="break-inside-avoid mb-4">
              {col.to ? (
                <Link
                  to={col.to}
                  onClick={onNavigate}
                  className="block px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-400 hover:text-purple-500 dark:text-gray-500 dark:hover:text-purple-400"
                >
                  {col.title}
                </Link>
              ) : (
                <div className="px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500">
                  {col.title}
                </div>
              )}
              <div className="flex flex-col">
                {col.tools.map((t) => {
                  const delay = Math.min(running, 12) * 20;
                  running += 1;
                  return (
                    <Link
                      key={t.id}
                      to={`/${t.id}`}
                      onClick={onNavigate}
                      style={{ animationDelay: `${delay}ms` }}
                      className={`${styles.menuItem} flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-sm text-gray-700 dark:text-gray-200 hover:bg-purple-50 dark:hover:bg-gray-700/60 transition-colors`}
                    >
                      <IconChip tint={getToolTint(t)}>{t.icon}</IconChip>
                      <span className="min-w-0 leading-tight">{t.short || t.title}</span>
                      {t.status === 'soon' && (
                        <span className="ml-auto shrink-0 text-[9px] font-semibold uppercase tracking-wide bg-gray-200 dark:bg-gray-700 text-gray-500 dark:text-gray-300 px-1 py-0.5 rounded">
                          soon
                        </span>
                      )}
                    </Link>
                  );
                })}
                {col.more && (
                  <Link
                    to={col.more}
                    onClick={onNavigate}
                    className="mt-1 px-2 py-1 text-xs font-medium text-purple-600 dark:text-purple-400 hover:underline"
                  >
                    See all →
                  </Link>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

const Navigation = () => {
  const { dark, toggle } = useTheme();
  const [scrolled, setScrolled] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [openDropdown, setOpenDropdown] = useState(null);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 50);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // The mobile menu can grow taller than the screen once a group (e.g. "PDF
  // Tools", ~25 links) is expanded. It used to sit inline in this `position:
  // sticky` nav, which on some mobile browsers traps the page scroll once the
  // sticky element itself is taller than the viewport — you could not scroll
  // at all until the group was collapsed again. Locking body scroll and
  // letting the panel scroll itself (below) fixes that for good.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const prevOverflow = document.body.style.overflow;
    const prevTouch = document.body.style.touchAction;
    document.body.style.overflow = 'hidden';
    document.body.style.touchAction = 'none';
    return () => {
      document.body.style.overflow = prevOverflow;
      document.body.style.touchAction = prevTouch;
    };
  }, [menuOpen]);

  const navClass = [
    styles.navbarSticky,
    scrolled ? styles.navbarScrolled : 'bg-white dark:bg-gray-800',
    scrolled && dark ? styles.dark : '',
    'border-b border-gray-200 dark:border-gray-700',
  ].join(' ');

  const closeAll = () => {
    setOpenDropdown(null);
    setMenuOpen(false);
  };

  return (
    <nav className={navClass}>
      <div className="container mx-auto px-4">
        <div className="flex justify-between items-center h-16">
          <Link to="/" className="flex items-center" onClick={closeAll} aria-label="FileQuick — home">
            {/* The tagline can't wrap: no room for it on phones, or beside the full
                menu on small laptops (1024-1279px). */}
            <Logo
              markClassName="h-10 w-10"
              wordClassName="text-xl"
              showTagline
              taglineClassName="hidden sm:block lg:hidden xl:block"
            />
          </Link>

          <div className="hidden lg:flex items-center gap-0.5 rounded-full border border-black/[0.06] bg-white/50 px-1.5 py-1 shadow-sm backdrop-blur-md dark:border-white/10 dark:bg-white/[0.06]">
            <Link
              to="/"
              className="hidden xl:block whitespace-nowrap px-3 py-1.5 rounded-full text-sm font-medium text-gray-700 transition-colors hover:bg-black/[0.04] hover:text-purple-600 dark:text-gray-200 dark:hover:bg-white/10 dark:hover:text-purple-300"
            >
              Home
            </Link>
            {NAV_CATEGORIES.map((cat) => {
              const open = openDropdown === cat.slug;
              return (
                <div
                  key={cat.slug}
                  className="relative"
                  onMouseEnter={() => setOpenDropdown(cat.slug)}
                  onMouseLeave={() => setOpenDropdown(null)}
                >
                  <Link
                    to={cat.to || `/${cat.slug}`}
                    className={`flex items-center whitespace-nowrap px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${
                      open
                        ? 'bg-black/[0.05] text-purple-600 dark:bg-white/10 dark:text-purple-300'
                        : 'text-gray-700 hover:bg-black/[0.04] hover:text-purple-600 dark:text-gray-200 dark:hover:bg-white/10 dark:hover:text-purple-300'
                    }`}
                  >
                    {cat.label}
                    {cat.badge && (
                      <span className="ml-1.5 rounded-full bg-violet-100 px-1.5 py-px text-[10px] font-bold text-violet-700 dark:bg-violet-500/20 dark:text-violet-300">
                        {cat.badge}
                      </span>
                    )}
                    <Chevron open={open} />
                  </Link>
                  {open && (
                    <MegaMenu columns={getMenuColumns(cat.slug)} onNavigate={closeAll} />
                  )}
                </div>
              );
            })}
            <Link
              to="/pdf-editor"
              onClick={closeAll}
              className="whitespace-nowrap px-3 py-1.5 rounded-full text-sm font-medium text-gray-700 transition-colors hover:bg-black/[0.04] hover:text-purple-600 dark:text-gray-200 dark:hover:bg-white/10 dark:hover:text-purple-300 inline-flex items-center"
            >
              PDF Editor
              <span className="ml-1.5 rounded-full bg-violet-100 px-1.5 py-px text-[10px] font-bold text-violet-700 dark:bg-violet-500/20 dark:text-violet-300">NEW</span>
            </Link>
          </div>

          <div className="flex items-center gap-1">
            <SupportLink
              className="p-2 rounded-md text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-white"
              title="Support this project"
              aria-label="Support this project"
            >
              ☕
            </SupportLink>
            <button
              onClick={toggle}
              aria-label="Toggle dark mode"
              className="p-2 rounded-md text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-white"
            >
              {dark ? <SunIcon /> : <MoonIcon />}
            </button>
            {!isDesktop() && (
              <Link
                to="/download"
                onClick={closeAll}
                aria-label="Download"
                title="Download the Windows app"
                className="hidden lg:inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-black/[0.08] bg-white/50 px-3.5 py-1.5 text-sm font-semibold text-gray-700 shadow-sm backdrop-blur-md transition-colors hover:border-indigo-300 hover:text-indigo-700 dark:border-white/10 dark:bg-white/[0.06] dark:text-gray-200 dark:hover:border-indigo-600"
              >
                <LuMonitorDown className="h-4 w-4" />
                <span className="hidden xl:inline">Download</span>
              </Link>
            )}
            <Link
              to="/login"
              onClick={closeAll}
              className="hidden lg:inline-flex items-center whitespace-nowrap rounded-full border border-black/[0.08] bg-white/50 px-3.5 py-1.5 text-sm font-semibold text-gray-700 shadow-sm backdrop-blur-md transition-colors hover:border-purple-300 hover:text-purple-700 dark:border-white/10 dark:bg-white/[0.06] dark:text-gray-200 dark:hover:border-purple-600"
            >
              Login
            </Link>
            <Link
              to="/signup"
              onClick={closeAll}
              className="ml-0.5 hidden lg:inline-flex items-center whitespace-nowrap rounded-full bg-indigo-600 px-3.5 py-1.5 text-sm font-semibold text-white shadow-sm shadow-indigo-600/25 hover:bg-indigo-700"
            >
              Sign Up Free
            </Link>
            <button
              onClick={() => setMenuOpen((v) => !v)}
              className="lg:hidden ml-1 p-2 rounded-md text-gray-500 dark:text-gray-400"
              aria-label="Menu"
            >
              <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d={menuOpen ? 'M6 18L18 6M6 6l12 12' : 'M4 6h16M4 12h16M4 18h16'} />
              </svg>
            </button>
          </div>
        </div>

        {menuOpen && (
          // Phones/tablets: one simple grid of the tools most people need
          // (data/tools.jsx MOBILE_TOOL_GROUPS) instead of 40 links in accordions.
          <div
            className={`${styles.scaleIn} lg:hidden pb-4 pt-1 border-t border-gray-200 dark:border-gray-700 overflow-y-auto overscroll-contain`}
            style={{ maxHeight: 'calc(100vh - 4rem)', WebkitOverflowScrolling: 'touch' }}
          >
            {getMobileToolGroups().map((g) => (
              <div key={g.title} className="mt-3">
                <div className="px-1 pb-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500">
                  {g.title}
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {g.tools.map((t) => (
                    <Link
                      key={t.id}
                      to={`/${t.id}`}
                      onClick={closeAll}
                      className="flex items-center gap-2.5 rounded-xl border border-gray-200 bg-white px-2.5 py-2.5 text-[13.5px] font-medium text-gray-800 active:bg-gray-100 dark:border-gray-700 dark:bg-gray-900/40 dark:text-gray-100 dark:active:bg-gray-700"
                    >
                      <IconChip tint={getToolTint(t)}>{t.icon}</IconChip>
                      <span className="min-w-0 leading-tight">{t.short || t.title}</span>
                    </Link>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </nav>
  );
};

export default Navigation;
