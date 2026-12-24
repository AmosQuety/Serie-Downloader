import { app, BrowserWindow, Menu } from "electron";
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
import type BetterSqlite3 from "better-sqlite3";
import { fileURLToPath } from "node:url";
import path from "node:path";

import DownloadManager from "./DownloadManager";
import Store from "electron-store";
import { registerAllIpcHandlers } from "./ipc";
import { initDatabase } from "./database";
import { createDownloadService } from "./downloadService";
import { kbpsToBytesPerSecond } from "./ipc/downloadHandlers";
import { UpdateManager } from "./UpdateManager";

// Initialize electron-store for persistings settings
const store = new Store();

// Default download path to user's downloads folder if not set
if (!store.get("downloadPath")) {
  store.set("downloadPath", app.getPath("downloads"));
}

// Setup Constants
// ----------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Set application root directory
process.env.APP_ROOT = path.join(__dirname, "..");

// Define build paths
export const VITE_DEV_SERVER_URL = process.env["VITE_DEV_SERVER_URL"];
export const MAIN_DIST = path.join(process.env.APP_ROOT, "dist-electron");
export const RENDERER_DIST = path.join(process.env.APP_ROOT, "dist");

// Set static assets path
process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
  ? path.join(process.env.APP_ROOT, "public")
  : RENDERER_DIST;

// ----------------------
// Global Variables
// ----------------------

let win: BrowserWindow | null = null;
let updateManager: UpdateManager | null = null;

// Create DownloadManager instance
const downloadManager = new DownloadManager();

// ----------------------
// Database Initialization
// ----------------------

const dbPath = path.join(app.getPath("userData"), "downloads.db");
const db: BetterSqlite3.Database = new Database(dbPath);
initDatabase(db);

const downloadService = createDownloadService({
  db,
  downloadManager,
  getWindow: () => win,
});

// Apply the saved speed limit (stored in KB/s) from the start, not only
// after the Settings page is saved again.
downloadManager.setMaxSpeed(kbpsToBytesPerSecond(store.get("maxSpeed")));

// ----------------------
// IPC Handlers
// ----------------------

function setupIPCHandlers() {
  registerAllIpcHandlers({
    getWindow: () => win,
    db,
    store,
    downloadManager,
    downloadService,
  });
}

// ----------------------

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    icon: path.join(process.env.VITE_PUBLIC!, "electron-vite.svg"),
    webPreferences: {
      preload: path.join(__dirname, "preload.mjs"),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  // Send initial message to renderer process
  win.webContents.on("did-finish-load", () => {
    win?.webContents.send("main-process-message", new Date().toLocaleString());

    // Check for updates once per app run, and only in an installed build.
    // This used to run on every page load, adding another set of updater
    // listeners each time the window reloaded.
    if (!updateManager && app.isPackaged && win) {
      updateManager = new UpdateManager(win);
      updateManager.checkForUpdates();
    }
  });

  const setupMenu = () => {
    Menu.setApplicationMenu(null);
  };

  setupMenu();

  // Load renderer
  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL);
    // Open DevTools for debugging in development
    win.webContents.openDevTools();
  } else {
    win.loadFile(path.join(RENDERER_DIST, "index.html"));
  }
}

// ----------------------
// App Event Listeners
// ----------------------

// Quit when all windows are closed (except on macOS)
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
    win = null;
  }
});

// Re-create a window in the app when the dock icon is clicked (macOS)
app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// Create window and setup IPC when ready
app.whenReady().then(() => {
  // 1. Remove default menus for native feel
  Menu.setApplicationMenu(null);

  // 2. Setup IPC and Create window
  setupIPCHandlers();
  createWindow();

  // 3. Continue downloads that were running when the app last closed
  downloadService.resumeInterrupted();
});