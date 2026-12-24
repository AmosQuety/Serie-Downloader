import { spawn } from 'child_process';
import { shell } from 'electron';
import path from 'path';
import fs from 'fs';
import { logInfo, logError } from './logger';

export interface PlayerInfo {
  name: string;
  path: string;
  type: 'vlc' | 'mpv';
}

class PlayerManager {
  private players: PlayerInfo[] = [];

  constructor() {
    this.detectPlayers();
  }

  private detectPlayers() {
    const candidates = PlayerManager.candidatePaths(process.platform, process.env);

    for (const p of candidates) {
      if (!this.players.some((known) => known.path === p.path) && fs.existsSync(p.path)) {
        this.players.push(p);
        logInfo(`Detected player: ${p.name} at ${p.path}`);
      }
    }
  }

  /** Usual install locations of VLC and mpv on Windows, macOS and Linux. */
  static candidatePaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): PlayerInfo[] {
    if (platform === 'win32') {
      return [
        { name: 'VLC', type: 'vlc', path: 'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe' },
        { name: 'VLC', type: 'vlc', path: 'C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe' },
        { name: 'MPV', type: 'mpv', path: 'C:\\Program Files\\mpv\\mpv.exe' },
        ...(env.LOCALAPPDATA ? [{ name: 'MPV', type: 'mpv' as const, path: path.win32.join(env.LOCALAPPDATA, 'mpv', 'mpv.exe') }] : []),
      ];
    }
    if (platform === 'darwin') {
      return [
        { name: 'VLC', type: 'vlc', path: '/Applications/VLC.app/Contents/MacOS/VLC' },
        { name: 'MPV', type: 'mpv', path: '/Applications/mpv.app/Contents/MacOS/mpv' },
        { name: 'MPV', type: 'mpv', path: '/opt/homebrew/bin/mpv' },
        { name: 'MPV', type: 'mpv', path: '/usr/local/bin/mpv' },
      ];
    }
    return [
      { name: 'VLC', type: 'vlc', path: '/usr/bin/vlc' },
      { name: 'VLC', type: 'vlc', path: '/snap/bin/vlc' },
      { name: 'MPV', type: 'mpv', path: '/usr/bin/mpv' },
      { name: 'MPV', type: 'mpv', path: '/usr/local/bin/mpv' },
    ];
  }

  public getAvailablePlayers(): PlayerInfo[] {
    return this.players;
  }

  /**
   * Sanitizes the path to prevent command injection.
   * Node process.spawn handles arguments as an array, which is already safer than exec.
   * We still normalize and check existence.
   */
  private sanitizePath(filePath: string): string {
    const normalized = path.normalize(filePath);
    if (!fs.existsSync(normalized)) {
      throw new Error(`File does not exist: ${normalized}`);
    }
    return normalized;
  }

  public async playFile(filePath: string, startTime: number = 0): Promise<void> {
    const sanitizedPath = this.sanitizePath(filePath);
    const player = this.players[0]; // Default to first detected
    if (!player) {
      // Open with the system's default app. This replaces a "cmd /c start"
      // call that ran through a shell with the file name unescaped (a name
      // containing & or | could run commands) and only worked on Windows.
      logInfo('No specific player detected, opening with the system default app.');
      const failure = await shell.openPath(sanitizedPath);
      if (failure) throw new Error(failure);
      return;
    }

    const args: string[] = [sanitizedPath];

    if (startTime > 0) {
      if (player.type === 'vlc') {
        args.push(`--start-time=${startTime}`);
      } else if (player.type === 'mpv') {
        args.push(`--start=${startTime}`);
      }
    }

    logInfo(`Launching ${player.name} for ${sanitizedPath} at ${startTime}s`);

    return new Promise((resolve, reject) => {
      const child = spawn(player.path, args, {
        detached: true,
        stdio: 'ignore'
      });

      child.on('error', (err) => {
        logError(`Failed to start player: ${err.message}`);
        reject(err);
      });

      child.on('exit', (code) => {
        logInfo(`Player exited with code ${code}`);
        resolve();
      });

      // Unref allows the parent to exit independently if needed, 
      // but here we wait for 'exit' to save progress.
      // child.unref(); 
    });
  }
}

export const playerManager = new PlayerManager();
