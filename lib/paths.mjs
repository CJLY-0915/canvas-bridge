import { homedir } from 'node:os';
import { join } from 'node:path';

export function defaultStatePath() {
  const base = process.platform === 'win32' ? (process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')) : (process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'));
  return process.env.MASTERGO_HUB_STATE || join(base, 'MasterGo', 'VibeDesign', 'hub.json');
}
