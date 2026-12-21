import { $ } from './dom.js';

let isConnected = false;
let isBusy = false;
let connectedPort = '';

export function getIsConnected() { return isConnected; }
export function getIsBusy() { return isBusy; }

export function appendActivity(text) {
  const log = $('activity-log');
  const time = new Date().toLocaleTimeString([], { hour12: false });
  const entry = document.createElement('div');
  entry.textContent = '[' + time + '] ' + text;
  log.appendChild(entry);
  while (log.children.length > 50) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;

  // Mirrored into the busy overlay itself (under "Syncing…") so the latest
  // background-task status is visible without looking away to the
  // activity-log panel - the overlay is only ever shown while busy, so
  // there's nothing to hide/show here beyond just keeping the text current.
  $('busy-overlay-activity').textContent = text;
}

export function renderState() {
  const status = $('status');
  const dot = $('ready-dot');
  const readyText = $('ready-text');
  $('reset-btn').disabled = !(isConnected || isBusy);
  $('busy-overlay').hidden = !(isConnected && isBusy);
  if (!isConnected) {
    status.textContent = 'Disconnected';
    status.className = 'disconnected';
    dot.className = '';
    readyText.textContent = 'Not connected';
  } else if (isBusy) {
    status.textContent = 'Busy';
    status.className = 'connected';
    dot.className = 'busy';
    readyText.textContent = 'Busy — background task running, typing is paused';
  } else {
    status.textContent = 'Connected: ' + connectedPort;
    status.className = 'connected';
    dot.className = 'ready';
    readyText.textContent = 'Ready — click the terminal and type';
  }
}

export function setConnected(connected, port) {
  isConnected = connected;
  connectedPort = port;
  $('connect-btn').disabled = connected;
  $('disconnect-btn').disabled = !connected;
  renderState();
  if (connected) $('output').focus();
}

export function setBusy(busy) {
  isBusy = busy;
  renderState();
  if (!busy) updateTransferProgress(undefined);
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + 'M';
  return (bytes / 1024).toFixed(1) + 'K';
}

/** `transfer` is `{ fileName, direction, bytesTransferred, totalBytes }`, or undefined when no transfer is active. */
export function updateTransferProgress(transfer) {
  const wrap = $('busy-overlay-progress');
  if (!transfer) {
    wrap.hidden = true;
    return;
  }
  if (wrap.hidden) {
    // Rising edge: a transfer just started being shown (the first one, or
    // the next one in a queue of several) - re-arm the cancel button in
    // case it was left disabled by cancelling an earlier transfer. Doing
    // this only on the transition (not on every progress tick) matters
    // because the just-cancelled transfer can still report a tick or two
    // of its own while it unwinds - re-enabling on every tick would make
    // the button flicker back on right after the click that disabled it.
    $('busy-overlay-cancel-btn').disabled = false;
  }
  const verb = transfer.direction === 'send' ? 'Sending' : 'Receiving';
  const percent = transfer.totalBytes > 0
    ? Math.min(100, Math.round((transfer.bytesTransferred / transfer.totalBytes) * 100))
    : undefined;
  const amount = percent !== undefined
    ? `${percent}% (${formatBytes(transfer.bytesTransferred)} / ${formatBytes(transfer.totalBytes)})`
    : formatBytes(transfer.bytesTransferred);
  $('busy-overlay-progress-text').textContent = `${verb} ${transfer.fileName} — ${amount}`;
  $('busy-overlay-progress-fill').style.width = (percent ?? 0) + '%';
  wrap.hidden = false;
}
