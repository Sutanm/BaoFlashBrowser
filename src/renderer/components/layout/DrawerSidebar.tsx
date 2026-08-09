import React, { useCallback, useState } from 'react';
import {
  Camera,
  Clock,
  Download,
  Key,
  Minus,
  Plus,
  Puzzle,
  Settings as SettingsIcon,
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
import type { ActivePanel } from '@shared/types/passwords';

export const SIDEBAR_WIDTH = 316;

type SidebarPanel = Extract<ActivePanel, 'favorites' | 'history' | 'downloads'>;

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

const SIDEBAR_PANELS: SidebarPanel[] = ['favorites', 'history', 'downloads'];

export function isSidebarPanel(panel: ActivePanel): panel is SidebarPanel {
  return panel !== null && SIDEBAR_PANELS.includes(panel as SidebarPanel);
}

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

  if (!isSidebarPanel(activePanel)) return null;

  const activeTitle = activePanel === 'favorites'
    ? LL.sidebar.favorites()
    : activePanel === 'history'
      ? LL.sidebar.history()
      : LL.sidebar.downloads();

  const panelTabs: Array<{ id: SidebarPanel; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'favorites', label: LL.sidebar.favorites(), icon: Star },
    { id: 'history', label: LL.sidebar.history(), icon: Clock },
    { id: 'downloads', label: LL.sidebar.downloads(), icon: Download },
  ];

  return (
    <aside className="library-sidebar" style={{ width: SIDEBAR_WIDTH }}>
      <div className="library-sidebar-header">
        <strong>{activeTitle}</strong>
        <button type="button" className="btn-icon btn-icon-compact" onClick={() => setActivePanel(null)} title={LL.close()}>
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="library-sidebar-tabs" role="tablist">
        {panelTabs.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={activePanel === id}
            className="library-sidebar-tab"
            onClick={() => setActivePanel(id)}
          >
            <Icon className="w-4 h-4" />
            <span>{label}</span>
            {id === 'downloads' && downloadCount > 0 && <span className="sidebar-count">{downloadCount}</span>}
          </button>
        ))}
      </div>

      <div className="library-sidebar-content">
        {activePanel === 'favorites' && (
          <FavoritesPanel
            currentUrl={currentUrl}
            currentTitle={currentTitle}
            currentFavicon={currentFavicon}
            onOpenUrl={onOpenUrl}
          />
        )}
        {activePanel === 'history' && <HistoryPanel currentUrl={currentUrl} onOpenUrl={onOpenUrl} />}
        {activePanel === 'downloads' && <DownloadsPanel />}
      </div>

      <div className="library-sidebar-tools">
        <div className="sidebar-tool-row">
          <span>{LL.settings.zoom()}</span>
          <div className="sidebar-zoom-controls">
            <button type="button" onClick={onZoomOut} title={LL.addressbar.zoomOut()}><Minus className="w-3.5 h-3.5" /></button>
            <button type="button" onClick={onZoomReset} className="sidebar-zoom-value">{zoomPercent}%</button>
            <button type="button" onClick={onZoomIn} title={LL.addressbar.zoomIn()}><Plus className="w-3.5 h-3.5" /></button>
          </div>
        </div>
        <div className="sidebar-tool-actions">
          <button type="button" onClick={handleScreenshot} disabled={screenshotting}>
            <Camera className="w-4 h-4" />
            <span>{LL.settings.screenshot.capture()}</span>
          </button>
          <button type="button" onClick={onToggleMute}>
            {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            <span>{isMuted ? LL.addressbar.unmute() : LL.addressbar.mute()}</span>
          </button>
        </div>
      </div>

      <div className="library-sidebar-footer">
        <button type="button" onClick={() => setActivePanel('userscripts')}>
          <Puzzle className="w-4 h-4" /><span>{LL.sidebar.userscripts()}</span>
        </button>
        <button type="button" onClick={() => setActivePanel('passwords')}>
          <Key className="w-4 h-4" /><span>{LL.sidebar.passwords()}</span>
        </button>
        <button type="button" onClick={() => setActivePanel('settings')}>
          <SettingsIcon className="w-4 h-4" /><span>{LL.sidebar.settings()}</span>
        </button>
      </div>
    </aside>
  );
};

export default DrawerSidebar;
