import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Camera,
  Clock3,
  Download,
  KeyRound,
  Minus,
  Plus,
  Puzzle,
  Settings,
  Star,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useI18nContext } from '@renderer/i18n/i18n-react';
import { useDataStore } from '@renderer/store/useDataStore';
import FavoritesPanel from '../panels/FavoritesPanel';
import HistoryPanel from '../panels/HistoryPanel';
import DownloadsPanel from '../panels/DownloadsPanel';
import PasswordsPanel from '../panels/PasswordsPanel';
import SettingsPanel from '../panels/SettingsPanel';
import UserscriptsPage from '../userscripts/UserscriptsPage';
import type { ActivePanel } from '@shared/types/passwords';

export const SIDEBAR_WIDTH = 380;

type PrimaryPanel = Extract<ActivePanel, 'favorites' | 'history' | 'downloads'>;

interface DrawerSidebarProps {
  currentUrl: string;
  currentTitle: string;
  currentFavicon?: string;
  onOpenUrl: (url: string, newTab: boolean) => void;
  zoomPercent: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomReset: () => void;
  isMuted: boolean;
  onToggleMute: () => void;
  downloadCount: number;
}

const isPrimaryPanel = (panel: ActivePanel): panel is PrimaryPanel =>
  panel === 'favorites' || panel === 'history' || panel === 'downloads';

const DrawerSidebar: React.FC<DrawerSidebarProps> = ({
  currentUrl,
  currentTitle,
  currentFavicon,
  onOpenUrl,
  zoomPercent,
  onZoomIn,
  onZoomOut,
  onZoomReset,
  isMuted,
  onToggleMute,
  downloadCount,
}) => {
  const activePanel = useDataStore((state) => state.activePanel);
  const setActivePanel = useDataStore((state) => state.setActivePanel);
  const pushToast = useDataStore((state) => state.pushToast);
  const { LL } = useI18nContext();
  const [screenshotting, setScreenshotting] = useState(false);
  const lastPrimaryRef = useRef<PrimaryPanel>('favorites');

  useEffect(() => {
    if (isPrimaryPanel(activePanel)) lastPrimaryRef.current = activePanel;
  }, [activePanel]);

  const handleScreenshot = useCallback(async () => {
    if (screenshotting) return;
    setScreenshotting(true);
    try {
      const result = await window.electronAPI.screenshot.captureActive({ save: true, returnData: false });
      if (result.success && result.filePath) {
        pushToast({
          message: `${LL.settings.screenshot.captured()} (${result.filePath.split(/[\\/]/).pop()})`,
          type: 'success',
          actions: [{
            label: LL.settings.screenshot.openFolder(),
            primary: true,
            onClick: () => { void window.electronAPI.screenshot.reveal(result.filePath as string); },
          }],
        });
      } else {
        pushToast({ message: `${LL.settings.screenshot.captureFailed()}: ${result.error || ''}`, type: 'error' });
      }
    } catch {
      pushToast({ message: LL.settings.screenshot.captureFailed(), type: 'error' });
    } finally {
      setScreenshotting(false);
    }
  }, [LL, pushToast, screenshotting]);

  if (activePanel === null) return null;

  const title = activePanel === 'favorites' ? LL.sidebar.favorites()
    : activePanel === 'history' ? LL.sidebar.history()
      : activePanel === 'downloads' ? LL.sidebar.downloads()
        : activePanel === 'passwords' ? LL.sidebar.passwords()
          : activePanel === 'userscripts' ? LL.sidebar.userscripts()
            : LL.sidebar.settings();

  const primaryTabs: Array<{ id: PrimaryPanel; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'favorites', label: LL.sidebar.favorites(), icon: Star },
    { id: 'history', label: LL.sidebar.history(), icon: Clock3 },
    { id: 'downloads', label: LL.sidebar.downloads(), icon: Download },
  ];

  return (
    <aside className="library-sidebar" style={{ width: SIDEBAR_WIDTH }}>
      <header className="library-sidebar-header">
        <div className="sidebar-title-group">
          {!isPrimaryPanel(activePanel) && (
            <button type="button" className="btn-icon btn-icon-compact" onClick={() => setActivePanel(lastPrimaryRef.current)} title={LL.back()}>
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}
          <strong>{title}</strong>
        </div>
        <button type="button" className="btn-icon btn-icon-compact" onClick={() => setActivePanel(null)} title={LL.close()}>
          <X className="w-4 h-4" />
        </button>
      </header>

      {isPrimaryPanel(activePanel) && (
        <nav className="library-sidebar-tabs" aria-label={title}>
          {primaryTabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-current={activePanel === id ? 'page' : undefined}
              className="library-sidebar-tab"
              onClick={() => setActivePanel(id)}
            >
              <Icon className="w-4 h-4" />
              <span>{label}</span>
              {id === 'downloads' && downloadCount > 0 && <span className="sidebar-count">{downloadCount}</span>}
            </button>
          ))}
        </nav>
      )}

      <main className={`library-sidebar-content panel-${activePanel}`}>
        {activePanel === 'favorites' && (
          <FavoritesPanel currentUrl={currentUrl} currentTitle={currentTitle} currentFavicon={currentFavicon} onOpenUrl={onOpenUrl} />
        )}
        {activePanel === 'history' && <HistoryPanel currentUrl={currentUrl} onOpenUrl={onOpenUrl} />}
        {activePanel === 'downloads' && <DownloadsPanel />}
        {activePanel === 'passwords' && <PasswordsPanel />}
        {activePanel === 'userscripts' && <UserscriptsPage />}
        {activePanel === 'settings' && (
          <SettingsPanel
            zoomPercent={zoomPercent}
            onZoomIn={onZoomIn}
            onZoomOut={onZoomOut}
            onZoomReset={onZoomReset}
            onOpenUrl={onOpenUrl}
          />
        )}
      </main>

      <div className="sidebar-utility-strip">
        <div className="sidebar-zoom-controls" aria-label={LL.settings.zoom()}>
          <button type="button" onClick={onZoomOut} title={LL.addressbar.zoomOut()}><Minus className="w-3.5 h-3.5" /></button>
          <button type="button" onClick={onZoomReset} className="sidebar-zoom-value">{zoomPercent}%</button>
          <button type="button" onClick={onZoomIn} title={LL.addressbar.zoomIn()}><Plus className="w-3.5 h-3.5" /></button>
        </div>
        <button type="button" className="sidebar-square-action" onClick={handleScreenshot} disabled={screenshotting} title={LL.settings.screenshot.capture()}>
          <Camera className="w-4 h-4" />
        </button>
        <button type="button" className="sidebar-square-action" onClick={onToggleMute} title={isMuted ? LL.addressbar.unmute() : LL.addressbar.mute()}>
          {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
        </button>
      </div>

      <footer className="library-sidebar-footer">
        <button type="button" aria-current={activePanel === 'userscripts' ? 'page' : undefined} onClick={() => setActivePanel('userscripts')} title={LL.sidebar.userscripts()}>
          <Puzzle className="w-4 h-4" /><span>{LL.sidebar.userscripts()}</span>
        </button>
        <button type="button" aria-current={activePanel === 'passwords' ? 'page' : undefined} onClick={() => setActivePanel('passwords')} title={LL.sidebar.passwords()}>
          <KeyRound className="w-4 h-4" /><span>{LL.sidebar.passwords()}</span>
        </button>
        <button type="button" aria-current={activePanel === 'settings' ? 'page' : undefined} onClick={() => setActivePanel('settings')} title={LL.sidebar.settings()}>
          <Settings className="w-4 h-4" /><span>{LL.sidebar.settings()}</span>
        </button>
      </footer>
    </aside>
  );
};

export default DrawerSidebar;
