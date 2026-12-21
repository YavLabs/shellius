import { useState, useEffect } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Sidebar from './Sidebar';
import Topbar from './Topbar';
import Footer from './Footer';
import FlowRing from '@/components/common/FlowRing';

// Same rings as the auth pages, far fainter (see .app-ambient in index.css).
const AMBIENT_RINGS = [
  { colors: ['#8FB6F5', '#A7AEF4', '#B9A6F2'], seed: 7, dur: 22 },
  { colors: ['#6B54C4', '#B9A6F2', '#8FB6F5'], seed: 19, dur: 26 },
  { colors: ['#3D63B8', '#8FB6F5', '#B9A6F2'], seed: 29, dur: 24 },
];
import CommandPalette from '@/components/command/CommandPalette';
import BottomNav from '@/components/mobile/BottomNav';
import useIsMobile from '@/hooks/useIsMobile';
import useKeyboardOpen from '@/hooks/useKeyboardOpen';
import { isBottomNavHidden } from '@/lib/mobileNav';
import ShortcutsDialog from '@/components/command/ShortcutsDialog';
import { CommandPaletteProvider } from '@/context/CommandPaletteContext';
import { PageActionsProvider } from '@/context/PageActionsContext';
import { QuickConnectProvider } from '@/context/QuickConnectContext';
import { TerminalWorkspaceProvider } from '@/context/TerminalWorkspaceContext';
import { FilesUploadsProvider } from '@/context/FilesUploadsContext';
import FilesUploadTray from '@/components/files/FilesUploadTray';
import useKeyboardShortcuts from '@/hooks/useKeyboardShortcuts';
import useDocumentTitle from '@/hooks/useDocumentTitle';
import { useAuth } from '@/context/AuthContext';

/**
 * GlobalShortcuts — mounts useKeyboardShortcuts() as a descendant of
 * QuickConnectProvider so it can read Quick Connect's "allowed" state (the
 * hook needs it to gate the "g q" sequence's visibility in help/menus).
 * Renders nothing.
 */
function GlobalShortcuts() {
  useKeyboardShortcuts();
  return null;
}

function AppLayout() {
  useDocumentTitle();
  const location = useLocation();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // Phone navigation drawer — opened from the Topbar menu button.
  const [navOpen, setNavOpen] = useState(false);
  const isMobile = useIsMobile();
  const keyboardOpen = useKeyboardOpen();

  useEffect(() => {
    const open = () => setShortcutsOpen(true);
    window.addEventListener('shellius:open-shortcuts', open);
    return () => window.removeEventListener('shellius:open-shortcuts', open);
  }, []);

  // Both the workspace (/terminals) and the standalone full-screen terminal
  // window (/terminal) own their full height directly (header row + a
  // flex-1 min-h-0 xterm pane) — no page scroll, so they need the
  // non-scrolling, min-h-0-constrained `main` too (see the min-h-0 comment
  // below for why this matters).
  // The Files page (/files) is laid out the same way (rail + panes own the height).
  const isTerminalsRoute =
    location.pathname === '/terminals' || location.pathname === '/terminal' || location.pathname === '/files';
  // Keyed by user: a different sign-in gets a fresh workspace (own tabs, own storage).
  const { user } = useAuth();
  // Phones: bottom navigation, except on the full-screen terminal and while
  // the keyboard is open in the terminal workspace (it needs the height).
  const showBottomNav = isMobile && !isBottomNavHidden(location.pathname, { keyboardOpen });

  return (
    // TerminalWorkspaceProvider must be the outermost of these two:
    // QuickConnectProvider renders <QuickConnectModal> as a sibling of its
    // own `children` (not inside them), and QuickConnectModal calls
    // useTerminalWorkspace() to open tabs — it only has TerminalWorkspace
    // context available if that provider is an ancestor of QuickConnectProvider
    // itself, not just of its children.
    <TerminalWorkspaceProvider key={user?.id || 'anon'}>
      <QuickConnectProvider>
        {/* Files page uploads live above the outlet so they survive navigation. */}
        <FilesUploadsProvider>
        <CommandPaletteProvider>
        <PageActionsProvider>
          <GlobalShortcuts />
          {/* h-dvh on phones: 100vh there includes the area behind the browser bars. */}
          <div className="flex h-screen overflow-hidden bg-background text-foreground max-md:h-dvh">
            <Sidebar mobileOpen={navOpen} onMobileOpenChange={setNavOpen} />
            <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
              {/* Phones: no top bar (see BottomNav). */}
              <Topbar onOpenNav={() => setNavOpen(true)} />
              {/* /terminals owns the full available height (no page scroll,
                  no footer) so the tab bar + panes fill the viewport. */}
              {isTerminalsRoute ? (
                // min-h-0 is load-bearing: without it this flex-1 column
                // child's default min-height:auto lets its content (the
                // xterm pane, sized by FitAddon) push it taller than the
                // viewport, clipping the last line/cursor with no way to
                // scroll to it. See docs/terminal-workspace.md.
                <main className="min-h-0 flex-1 overflow-hidden bg-muted/30 max-md:pt-[env(safe-area-inset-top)]">
                  <Outlet />
                </main>
              ) : (
                // Faint grid with the same centre vignette as the auth pages.
                // It lives on its own non-scrolling layer behind <main>: a mask
                // on <main> itself would fade the page content too.
                <div className="relative min-h-0 flex-1 bg-muted/30">
                  <div aria-hidden="true" className="bg-grid bg-grid-fade pointer-events-none absolute inset-0" />
                  {/* Faint brand ambience: bloom + slow blurred rings. */}
                  <div aria-hidden="true" className="app-ambient pointer-events-none absolute inset-0 overflow-hidden">
                    <div className="brand-bloom absolute inset-0" />
                    {AMBIENT_RINGS.map((r, i) => (
                      <FlowRing key={i} className={`app-ring app-ring-${i + 1}`} colors={r.colors} seed={r.seed} dur={r.dur} />
                    ))}
                  </div>
                  {/* Phones: no top bar, so keep clear of the notch / status bar. */}
                  <main className="app-main relative h-full overflow-y-auto overflow-x-hidden max-md:pt-[env(safe-area-inset-top)]">
                    <div className="min-h-[calc(100%-3rem)]">
                      <Outlet />
                    </div>
                    <Footer />
                  </main>
                </div>
              )}
              {/* In the column (not over the content), so nothing scrolls under it. */}
              {showBottomNav && <BottomNav />}
            </div>
          </div>

          {/* Mounted once so ⌘K / Ctrl+K / "/" work from any authenticated page */}
          <CommandPalette />
          <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
          <FilesUploadTray />
        </PageActionsProvider>
        </CommandPaletteProvider>
        </FilesUploadsProvider>
      </QuickConnectProvider>
    </TerminalWorkspaceProvider>
  );
}

export default AppLayout;
