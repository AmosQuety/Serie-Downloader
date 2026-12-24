import { create } from 'zustand';
import { DownloadItem } from '../types';

interface DownloadState {
  downloads: DownloadItem[];
  addDownload: (item: DownloadItem) => void;
  updateDownload: (url: string, updates: Partial<DownloadItem>) => void;
  removeDownload: (url: string) => void;
  clearHistory: () => void;
  /** Add items loaded from the database, skipping any URL already shown. */
  restoreQueue: (items: DownloadItem[]) => void;
}

export const useDownloadStore = create<DownloadState>((set) => ({
  downloads: [],
  // A URL appears once: starting it again replaces the old entry instead of
  // showing two cards for the same file.
  addDownload: (item) => set((state) => ({
    downloads: [item, ...state.downloads.filter((d) => d.url !== item.url)]
  })),
  updateDownload: (url, updates) => set((state) => ({
    downloads: state.downloads.map((d) => 
      d.url === url ? { ...d, ...updates } : d
    )
  })),
  removeDownload: (url) => set((state) => ({
    downloads: state.downloads.filter((d) => d.url !== url)
  })),
  clearHistory: () => set({ downloads: [] }),
  restoreQueue: (items) => set((state) => {
    const known = new Set(state.downloads.map((d) => d.url));
    return { downloads: [...state.downloads, ...items.filter((item) => !known.has(item.url))] };
  }),
}));

// Selectors for performance
export const selectDownloads = (state: DownloadState) => state.downloads;
export const selectUpdateDownload = (state: DownloadState) => state.updateDownload;
export const selectRemoveDownload = (state: DownloadState) => state.removeDownload;
export const selectAddDownload = (state: DownloadState) => state.addDownload;
