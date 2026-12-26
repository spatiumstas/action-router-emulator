export const STATE = {
  PID: 'router_emu_pid',
  MONITOR_SOCK: 'router_emu_monitor_sock',
  CONSOLE_LOG: 'router_emu_console_log',
  LAUNCHER_LOG: 'router_emu_launcher_log',
  RUN_DIR: 'router_emu_run_dir',
} as const;

export interface PresetData {
  filePath: string;
  key: string;
  name: string;
  contentHash: string;
  values: Record<string, string>;
  extraQemuArgs?: string[];
}

export interface PortForward {
  hostPort: number;
  guestPort: number;
  protocol: 'tcp' | 'udp';
}

export interface GitHubAsset {
  name: string;
  browser_download_url: string;
}

export interface GitHubRelease {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
  assets: GitHubAsset[];
}

export interface ReleasePlan {
  presetsVersion: string;
  binaryVersion: string;
  binaryAssetName: string;
  binaryAssetUrl: string;
  presetsAssetName: string;
  presetsAssetUrl: string;
}
