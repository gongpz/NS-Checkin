// ============================================================
// NodeSeek 自动签到 — Background Service Worker (v4.1)
// 后台标签页 + 页面上下文 fetch API
// 所有操作日志存入 storage，popup 可直接查看
// ============================================================

'use strict';

const CHECKIN_ALARM = 'nodeseek-checkin';
const LANDING_URL = 'https://www.nodeseek.com/';

const STORAGE = {
  LAST_DATE: 'lastCheckinDate',
  LAST_GAIN: 'lastCheckinGain',
  LAST_TIME: 'lastCheckinTime',
  MODE: 'checkinMode',
  LOCK: 'checkin_lock',
  LOG: 'lastCheckinLog',      // 最近一次签到日志
};
const LOCK_TTL_MS = 90_000;

// ============================================================
// 日志（写入 storage，popup 可查看）
// ============================================================
const logLines = [];
function log(...args) {
  const msg = args.join(' ');
  console.log('[NodeSeek]', msg);
  logLines.push(`${new Date().toLocaleTimeString()} ${msg}`);
}
async function saveLog(result) {
  logLines.push(`>>> 最终结果: ${JSON.stringify(result)}`);
  await chrome.storage.local.set({
    [STORAGE.LOG]: { time: Date.now(), lines: logLines.slice(-30) },
  });
}

// ============================================================
// 生命周期
// ============================================================
chrome.runtime.onInstalled.addListener(() => {
  log('扩展已安装 v4.1');
  chrome.alarms.create(CHECKIN_ALARM, { periodInMinutes: 120 });
  setTimeout(runCheckin, 8_000);
});

chrome.runtime.onStartup.addListener(() => {
  log('浏览器启动，10秒后签到');
  setTimeout(runCheckin, 10_000);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CHECKIN_ALARM) runCheckin();
});

// ============================================================
// 消息处理
// ============================================================
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.type) {
    case 'GET_STATUS':
      getStatus().then(sendResponse);
      return true;
    case 'GET_LOG':
      getLog().then(sendResponse);
      return true;
    case 'MANUAL_CHECKIN':
      runCheckin().then(sendResponse);
      return true;
    case 'SET_MODE':
      chrome.storage.local.set({ [STORAGE.MODE]: msg.mode }).then(() => sendResponse({ ok: true }));
      return true;
  }
});

// ============================================================
// 并发锁
// ============================================================
async function acquireLock() {
  const { [STORAGE.LOCK]: lockTime } = await chrome.storage.local.get(STORAGE.LOCK);
  if (lockTime && Date.now() - lockTime < LOCK_TTL_MS) return false;
  await chrome.storage.local.set({ [STORAGE.LOCK]: Date.now() });
  return true;
}
async function releaseLock() {
  await chrome.storage.local.remove(STORAGE.LOCK);
}

// ============================================================
// 核心签到流程
// ============================================================
async function runCheckin() {
  logLines.length = 0;
  const today = dateString();
  const stored = await chrome.storage.local.get([STORAGE.LAST_DATE, STORAGE.MODE]);

  if (stored[STORAGE.LAST_DATE] === today) {
    log('今日已完成签到');
    await saveLog({ success: true, already: true });
    return { success: true, already: true };
  }

  if (!(await acquireLock())) {
    log('已有签到任务进行中');
    return { success: false, message: '进行中' };
  }

  const isRandom = stored[STORAGE.MODE] === 'random';
  let tab = null;

  try {
    log(`开始签到 (${isRandom ? '试试手气' : '固定5鸡腿'})`);

    // 1. 打开后台标签页
    log('创建后台标签页…');
    tab = await chrome.tabs.create({ url: LANDING_URL, active: false });
    log(`标签页 tabId=${tab.id} 已创建`);

    // 2. 等待页面完成加载
    const loaded = await waitForTabComplete(tab.id, 25);
    log(`页面加载: ${loaded ? '完成' : '超时(继续)'}`);

    if (loaded) {
      // 额外等 Turnstile
      log('等待 Turnstile(5秒)…');
      await sleep(5_000);
    }

    // 3. 注入签到 API 调用
    log('注入 API 调用脚本…');
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: callCheckinApi,
      args: [isRandom],
    });

    const result = results?.[0]?.result;
    log(`API 返回: ${JSON.stringify(result)}`);

    // 4. 处理结果
    if (result && result.success) {
      await chrome.storage.local.set({
        [STORAGE.LAST_DATE]: today,
        [STORAGE.LAST_GAIN]: result.gain ?? null,
        [STORAGE.LAST_TIME]: Date.now(),
      });

      if (result.already) {
        log('今日已签到');
      } else {
        const gainStr = result.gain != null ? `${result.gain} 鸡腿` : '签到完成';
        notify('NodeSeek 签到成功 ✅', `🎁 获得 ${gainStr}`);
        log(`签到成功! +${gainStr}`);
      }
      await saveLog(result);
      return result;

    } else if (result && result.blocked) {
      log('被 Cloudflare 拦截，等待 10 秒后重试…');
      await sleep(10_000);

      const retry = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: callCheckinApi,
        args: [isRandom],
      });
      const retryResult = retry?.[0]?.result;
      log(`重试结果: ${JSON.stringify(retryResult)}`);

      if (retryResult && retryResult.success) {
        await chrome.storage.local.set({
          [STORAGE.LAST_DATE]: today,
          [STORAGE.LAST_GAIN]: retryResult.gain ?? null,
          [STORAGE.LAST_TIME]: Date.now(),
        });
        log('重试成功!');
        notify('NodeSeek 签到成功 ✅', `🎁 获得 ${retryResult.gain ?? '?'} 鸡腿`);
        await saveLog(retryResult);
        return retryResult;
      }

      log('重试仍失败: Cloudflare 拦截');
      notify('NodeSeek 签到失败 ❌', 'Cloudflare 拦截');
      await saveLog({ success: false, message: 'Cloudflare 拦截' });
      return { success: false, message: 'Cloudflare 拦截' };

    } else {
      const msg = result?.message || '无响应';
      log(`失败: ${msg}`);
      notify('NodeSeek 签到失败 ❌', msg);
      await saveLog(result || { success: false, message: msg });
      return { success: false, message: msg };
    }

  } catch (err) {
    log(`异常: ${err.message}`);
    notify('NodeSeek 签到失败 ❌', err.message);
    await saveLog({ success: false, message: err.message });
    return { success: false, message: err.message };
  } finally {
    // 清理标签页
    if (tab) {
      try { await chrome.tabs.remove(tab.id); } catch (_) {}
    }
    await releaseLock();
  }
}

// ============================================================
// 等待标签页加载
// ============================================================
async function waitForTabComplete(tabId, maxTries) {
  for (let i = 0; i < maxTries; i++) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'complete') return true;
    } catch (e) { return false; }
    await sleep(1000);
  }
  return false;
}

// ============================================================
// 在页面上下文调用签到 API（同源 fetch）
// ============================================================
function callCheckinApi(isRandom) {
  const url = isRandom
    ? '/api/attendance?random=true'
    : '/api/attendance';

  return fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Accept': 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
    },
    body: '{}',
  })
    .then(async (response) => {
      const text = await response.text();

      // Cloudflare 拦截
      if (response.status === 403 || response.status === 503 ||
          text.includes('Just a moment') || text.includes('cf-browser-verify') ||
          text.includes('challenge-platform') || text.includes('turnstile')) {
        return { blocked: true };
      }

      // 解析 JSON
      try {
        const data = JSON.parse(text);

        if (data.success) {
          const msg = data.message || '';
          if (/已.*签|已经|已签|already|重复/.test(msg)) {
            return { success: true, already: true, message: msg };
          }
          let gain = null;
          const m = msg.match(/(\d+)\s*(鸡腿|能量|积分|金币)/);
          if (m) gain = parseInt(m[1]);
          return { success: true, already: false, gain, message: msg };
        } else {
          return { success: false, message: data.message || '签到失败' };
        }
      } catch (_) {
        if (text.includes('cf-browser-verify') || text.includes('challenge-platform')) {
          return { blocked: true };
        }
        return { success: false, message: '响应异常: ' + text.slice(0, 100) };
      }
    })
    .catch((err) => {
      return { success: false, message: '网络错误: ' + err.message };
    });
}

// ============================================================
// 状态查询
// ============================================================
async function getStatus() {
  const stored = await chrome.storage.local.get([
    STORAGE.LAST_DATE, STORAGE.LAST_GAIN, STORAGE.LAST_TIME, STORAGE.MODE,
  ]);
  const today = dateString();
  return {
    checkedInToday: stored[STORAGE.LAST_DATE] === today,
    lastDate: stored[STORAGE.LAST_DATE] || null,
    lastGain: stored[STORAGE.LAST_GAIN] ?? null,
    lastTime: stored[STORAGE.LAST_TIME] || null,
    mode: stored[STORAGE.MODE] || 'default',
  };
}

async function getLog() {
  const { [STORAGE.LOG]: logEntry } = await chrome.storage.local.get(STORAGE.LOG);
  return logEntry || { time: null, lines: ['暂无签到记录'] };
}

// ============================================================
// 通知
// ============================================================
function notify(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message,
    silent: true,
  }, () => void chrome.runtime.lastError);
}

// ============================================================
// 工具
// ============================================================
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function dateString() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
