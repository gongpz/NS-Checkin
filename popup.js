// ============================================================
// NodeSeek 自动签到 — Popup 界面
// ============================================================

'use strict';

const $ = (sel) => document.querySelector(sel);

const MODE_KEY = 'checkinMode';
const STORAGE_KEYS = ['lastCheckinDate', 'lastCheckinGain', 'lastCheckinTime', MODE_KEY];

let pollTimer = null;

// ---- 初始化 ----
document.addEventListener('DOMContentLoaded', () => {
  refresh();
  loadLog();
  chrome.storage.onChanged.addListener(onStorageChanged);
});

// 监听 storage 变化自动刷新（扩展被弹出时后台可能正在签到）
function onStorageChanged(changes, area) {
  if (area !== 'local') return;
  if (changes.lastCheckinDate || changes.lastCheckinGain || changes.lastCheckinTime) {
    refresh();
  }
}

// ---- 模式切换 ----
$('#modeDefault').addEventListener('click', () => setMode('default'));
$('#modeRandom').addEventListener('click', () => setMode('random'));

async function setMode(mode) {
  await chrome.runtime.sendMessage({ type: 'SET_MODE', mode }).catch(() => {
    // SW 未响应时直接写 storage
    return chrome.storage.local.set({ [MODE_KEY]: mode });
  });
  updateModeUI(mode);
}

function updateModeUI(mode) {
  const def = $('#modeDefault');
  const rnd = $('#modeRandom');
  def.classList.toggle('active', mode === 'default');
  rnd.classList.toggle('active', mode === 'random');
}

// ---- 按钮事件 ----
$('#checkinBtn').addEventListener('click', async () => {
  const btn = $('#checkinBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>签到中…';

  try {
    const result = await chrome.runtime.sendMessage({ type: 'MANUAL_CHECKIN' });
    // 等待 storage 更新后刷新
    pollUntilDone();
  } catch {
    // SW 未响应，降级为打开页面触发签到
    await chrome.tabs.create({ url: 'https://www.nodeseek.com/' });
    pollUntilDone();
  }
});

$('#openSiteBtn').addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://www.nodeseek.com/' });
});

// ---- 日志 ----
$('#logToggle').addEventListener('click', () => {
  const content = $('#logContent');
  const toggle = $('#logToggle');
  if (content.style.display === 'none') {
    content.style.display = 'block';
    toggle.textContent = '📋 签到日志 ▴';
  } else {
    content.style.display = 'none';
    toggle.textContent = '📋 签到日志 ▾';
  }
  loadLog();
});

async function loadLog() {
  try {
    const logEntry = await chrome.runtime.sendMessage({ type: 'GET_LOG' });
    if (logEntry && logEntry.lines && logEntry.lines.length > 0) {
      $('#logSection').style.display = 'block';
      $('#logContent').textContent = logEntry.lines.join('\n');
      if (logEntry.time) {
        $('#logContent').textContent += '\n\n── ' + new Date(logEntry.time).toLocaleString();
      }
    }
  } catch (_) {
    // SW 未响应
  }
}

// ---- 状态刷新 ----
async function refresh() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS);
  const today = dateString();
  const status = {
    checkedInToday: stored.lastCheckinDate === today,
    lastDate: stored.lastCheckinDate || null,
    lastGain: stored.lastCheckinGain ?? null,
    lastTime: stored.lastCheckinTime || null,
    mode: stored[MODE_KEY] || 'default',
  };
  render(status);
  updateModeUI(status.mode);
}

function pollUntilDone() {
  stopPolling();
  let attempts = 0;
  pollTimer = setInterval(async () => {
    attempts++;
    const stored = await chrome.storage.local.get(STORAGE_KEYS);
    const today = dateString();
    if (stored.lastCheckinDate === today) {
      stopPolling();
      refresh();
    } else if (attempts >= 20) {
      // 10 seconds
      stopPolling();
      refresh();
    }
  }, 500);

  // 安全超时
  setTimeout(stopPolling, 15_000);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

// ---- 渲染 ----
function render(s) {
  const icon = $('#statusIcon');
  const title = $('#statusTitle');
  const detail = $('#statusDetail');
  const btn = $('#checkinBtn');

  if (s.checkedInToday) {
    icon.textContent = '✅';
    title.className = 'status-title green';
    title.textContent = '今日已签到';

    let d = '';
    if (s.lastGain != null) d += `🎁 获得 <b>${s.lastGain}</b> 鸡腿`;
    if (s.lastTime) {
      if (d) d += '<br>';
      d += `🕐 ${formatTime(s.lastTime)}`;
    }
    detail.innerHTML = d || '';
    btn.textContent = '✅ 今日已签到';
    btn.disabled = true;
  } else {
    icon.textContent = '⏳';
    title.className = 'status-title amber';
    title.textContent = '今日未签到';

    if (s.lastDate) {
      detail.innerHTML = `上次签到：${formatDate(s.lastDate)}`;
    } else {
      detail.textContent = '等待首次签到';
    }
    btn.textContent = '立即签到';
    btn.disabled = false;
  }
}

// ---- 工具 ----
function dateString() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function formatDate(ds) {
  if (!ds) return '';
  const p = ds.split('-');
  return p.length === 3 ? `${p[1]}月${parseInt(p[2])}日` : ds;
}
function formatTime(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
