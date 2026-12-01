// 데스크톱 알림 — 실패·중단(인증 만료·스톨)을 사람이 바로 알아채게 한다.
//
// auto-cycle.mjs 가 부른다. 추가 의존성 없이 OS 기본 도구를 best-effort 로 쓴다.
//   macOS   osascript display notification
//   Linux   notify-send (없으면 터미널 벨)
//   Windows powershell 풍선 알림
// 알림을 못 띄워도 파이프라인에는 영향이 없다(항상 stderr 에 한 줄 남긴다).

import { spawnSync } from 'node:child_process';

function q(s) {
  return JSON.stringify(String(s ?? ''));
}

/**
 * @param {{title?:string, message?:string, silent?:boolean}} p
 * @returns {{shown:boolean, channel:string}}
 */
export function notify({ title = 'fastview-content1-news', message = '', silent = false } = {}) {
  let channel = 'stderr';
  try {
    if (process.platform === 'darwin') {
      channel = 'osascript';
      spawnSync('osascript', ['-e', `display notification ${q(message)} with title ${q(title)}`], { stdio: 'ignore', timeout: 5000 });
    } else if (process.platform === 'win32') {
      channel = 'powershell';
      const script =
        "[reflection.assembly]::LoadWithPartialName('System.Windows.Forms') > $null;" +
        "$n=New-Object System.Windows.Forms.NotifyIcon;" +
        "$n.Icon=[System.Drawing.SystemIcons]::Information;" +
        `$n.Visible=$true;$n.ShowBalloonTip(8000,${q(title)},${q(message)},'Info');Start-Sleep -Seconds 1;$n.Dispose()`;
      spawnSync('powershell', ['-NoProfile', '-Command', script], { stdio: 'ignore', timeout: 8000 });
    } else {
      channel = 'notify-send';
      const res = spawnSync('notify-send', [String(title), String(message)], { stdio: 'ignore', timeout: 5000 });
      if (res.error) channel = 'stderr';
    }
  } catch {
    channel = 'stderr';
  }
  if (!silent) process.stderr.write(`\x07[알림] ${title} — ${message}\n`);
  return { shown: channel !== 'stderr', channel };
}
