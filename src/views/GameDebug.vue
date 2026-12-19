<script setup>
/**
 * 功能调试页（/admin/game-debug）
 *
 * 基于「在线游戏（自建）」（/webgame-alt/multi.html 同一个 webgame-alt 内核）做单窗口调试：
 *  - 左侧只允许打开一个游戏窗口（选定账号 → 打开 / 重开 / 关闭）
 *  - 右侧实时显示该窗口的 WebSocket 抓包：游戏页里的 ws-trace.js 会 postMessage 原始帧，
 *    这里用 bonProtocol 的 g_utils.parse 解出命令名与 body，用于分析每个界面的操作接口
 *  - 支持过滤（方向 / 命令 / 关键字）、命令统计、打点分隔、复制日志
 *
 * 不影响原有「在线游戏（自建）」多开页；帧的 /frontend-log 上报也保持原样。
 */
import { useMessage } from "naive-ui";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { g_utils } from "@/utils/bonProtocol";
import { copyText } from "@/utils/clipboard";
import { convertBinToLx } from "@/utils/gameLauncher";

const message = useMessage();

/** 最多保留的日志条数 */
const MAX_LOGS = 800;

const accounts = ref([]);
const selectedId = ref(null);
const launching = ref(false);
const frameSrc = ref("");
const frameKey = ref(0);

const logs = ref([]);
const paused = ref(false);
const autoScroll = ref(true);
const keyword = ref("");
const dirFilter = ref("all");
const cmdFilter = ref(null);
const copyFrom = ref(null);
const copyTo = ref(null);
const listRef = ref(null);
let nextLogId = 1;

/* ---------- 屏蔽命令：默认过滤 ack / 聊天通知 / 心跳空帧，可在工具栏增删（持久化） ---------- */
const IGNORE_STORE_KEY = "gameDebug:ignoreCmds";
/** 旧版默认列表：只含 ack / 聊天通知（用于迁移） */
const LEGACY_DEFAULT_CMDS = ["_sys/ack", "system_newchatmessagenotify"];
const DEFAULT_IGNORE_CMDS = [...LEGACY_DEFAULT_CMDS, "(心跳帧)"];

function loadIgnoreCmds() {
  try {
    const saved = JSON.parse(localStorage.getItem(IGNORE_STORE_KEY) || "null");
    if (Array.isArray(saved)) {
      const list = saved.map((s) => String(s).trim()).filter(Boolean);
      // 旧版默认列表（只含 ack / 聊天通知，或取消过其中一项）：
      // 自动并入新增默认屏蔽项并写回，之后完全以用户保存的列表为准
      const isLegacyDefault =
        list.length > 0 && list.every((s) => LEGACY_DEFAULT_CMDS.includes(s));
      if (isLegacyDefault) {
        const merged = [...new Set([...list, ...DEFAULT_IGNORE_CMDS])];
        try {
          localStorage.setItem(IGNORE_STORE_KEY, JSON.stringify(merged));
        } catch {
          /* ignore */
        }
        return merged;
      }
      return list;
    }
  } catch {
    /* 读不到就用默认值 */
  }
  return [...DEFAULT_IGNORE_CMDS];
}

const ignoreCmds = ref(loadIgnoreCmds());
const ignoreSet = computed(
  () =>
    new Set(
      (ignoreCmds.value || []).map((s) => String(s).trim().toLowerCase()).filter(Boolean),
    ),
);

watch(
  ignoreCmds,
  (val) => {
    try {
      localStorage.setItem(IGNORE_STORE_KEY, JSON.stringify(val || []));
    } catch {
      /* 忽略存储失败 */
    }
  },
  { deep: true },
);

/** 已被屏蔽命令的日志条数（用于提示当前过滤掉了多少） */
const ignoredCount = computed(
  () =>
    logs.value.filter(
      (item) => !item.mark && ignoreSet.value.has(String(item.cmd || "").toLowerCase()),
    ).length,
);

/** 屏蔽命令下拉可选项：当前日志里出现过的命令 + 已选中的值（也可直接输入新命令回车） */
const ignoreOptions = computed(() => {
  const names = new Set();
  for (const item of logs.value) {
    if (!item.mark && item.cmd) names.add(item.cmd);
  }
  for (const v of ignoreCmds.value || []) names.add(v);
  return [...names].sort().map((cmd) => ({ label: cmd, value: cmd }));
});

/* ---------- 游戏窗口尺寸（默认标准竖屏 360×640，可拖拽 / 手动设置，持久化） ---------- */
const WIN_DEFAULT = { w: 360, h: 640 };
const WIN_LIMIT = { minW: 220, minH: 300, maxW: 960, maxH: 1600 };
const WIN_STORE_KEY = "gameDebug:winSize";

const clampWinW = (v) =>
  Math.min(
    WIN_LIMIT.maxW,
    Math.max(WIN_LIMIT.minW, Math.round(Number(v) || WIN_DEFAULT.w)),
  );
const clampWinH = (v) =>
  Math.min(
    WIN_LIMIT.maxH,
    Math.max(WIN_LIMIT.minH, Math.round(Number(v) || WIN_DEFAULT.h)),
  );

function loadWinSize() {
  try {
    const saved = JSON.parse(localStorage.getItem(WIN_STORE_KEY) || "null");
    if (saved && Number.isFinite(Number(saved.w)) && Number.isFinite(Number(saved.h))) {
      return { w: clampWinW(saved.w), h: clampWinH(saved.h) };
    }
  } catch {
    /* 读不到就用默认值 */
  }
  return { ...WIN_DEFAULT };
}

const winInit = loadWinSize();
const winW = ref(winInit.w);
const winH = ref(winInit.h);
const draftW = ref(winInit.w);
const draftH = ref(winInit.h);
const resizing = ref(false);

function setWinSize(w, h) {
  winW.value = clampWinW(w);
  winH.value = clampWinH(h);
  draftW.value = winW.value;
  draftH.value = winH.value;
  try {
    localStorage.setItem(
      WIN_STORE_KEY,
      JSON.stringify({ w: winW.value, h: winH.value }),
    );
  } catch {
    /* 忽略存储失败 */
  }
}

/** 右下角拖拽改变窗口大小（拖拽时给 iframe 盖遮罩，避免事件被游戏页吞掉） */
let dragStart = null;
function onResizeMove(e) {
  if (!dragStart) return;
  setWinSize(
    dragStart.w + (e.clientX - dragStart.x),
    dragStart.h + (e.clientY - dragStart.y),
  );
}
function stopResize() {
  if (!dragStart) return;
  dragStart = null;
  resizing.value = false;
  window.removeEventListener("pointermove", onResizeMove);
  window.removeEventListener("pointerup", stopResize);
  window.removeEventListener("pointercancel", stopResize);
}
function startResize(e) {
  if (e.button !== undefined && e.button !== 0) return;
  e.preventDefault();
  dragStart = { x: e.clientX, y: e.clientY, w: winW.value, h: winH.value };
  resizing.value = true;
  window.addEventListener("pointermove", onResizeMove);
  window.addEventListener("pointerup", stopResize);
  window.addEventListener("pointercancel", stopResize);
}

const dirOptions = [
  { label: "全部方向", value: "all" },
  { label: "只看出站请求", value: "out" },
  { label: "只看回执", value: "in" },
];

const accountOptions = computed(() =>
  accounts.value.map((a) => ({
    label: a.server ? `${a.name}（${a.server}）` : a.name,
    value: a.id,
  })),
);

const cmdStats = computed(() => {
  const map = new Map();
  for (const item of logs.value) {
    if (item.mark || !item.cmd) continue;
    if (ignoreSet.value.has(String(item.cmd).toLowerCase())) continue;
    map.set(item.cmd, (map.get(item.cmd) || 0) + 1);
  }
  return [...map.entries()]
    .map(([cmd, count]) => ({ cmd, count }))
    .sort((a, b) => b.count - a.count);
});

const cmdOptions = computed(() =>
  cmdStats.value.slice(0, 200).map((s) => ({
    label: `${s.cmd} (${s.count})`,
    value: s.cmd,
  })),
);

const cmdStatsText = computed(() => {
  const top = cmdStats.value
    .slice(0, 3)
    .map((s) => `${s.cmd}×${s.count}`)
    .join("、");
  return top ? `Top: ${top}` : "暂无帧";
});

const filteredLogs = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  return logs.value.filter((item) => {
    if (item.mark) return true;
    if (ignoreSet.value.has(String(item.cmd || "").toLowerCase())) return false;
    if (dirFilter.value !== "all" && item.dir !== dirFilter.value) return false;
    if (cmdFilter.value && item.cmd !== cmdFilter.value) return false;
    if (!kw) return true;
    return (
      String(item.cmd || "").toLowerCase().includes(kw) ||
      String(item.pretty || "").toLowerCase().includes(kw)
    );
  });
});

/* ===================== 账号与 BIN ===================== */

/** 与多开工作台一致：账号来自 localStorage.gameTokens */
function loadAccounts() {
  let tokens = [];
  try {
    tokens = JSON.parse(localStorage.getItem("gameTokens") || "[]");
    if (!Array.isArray(tokens)) tokens = [];
  } catch {
    tokens = [];
  }
  accounts.value = tokens
    .filter((t) => t && t.id)
    .map((t, index) => ({
      id: String(t.id),
      name: String(t.name || "").trim() || `账号${index + 1}`,
      token: t.token || "",
      server: t.server || "",
    }));
  if (!selectedId.value && accounts.value.length) {
    selectedId.value = accounts.value[0].id;
  }
}

function normalizeBase64(value) {
  return String(value || "")
    .replace(/^data:.*base64,/, "")
    .replace(/\s+/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
}

function base64ToBytes(base64) {
  const binary = atob(normalizeBase64(base64));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function hexToBytes(hex) {
  const clean = String(hex || "").replace(/\s+/g, "");
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(clean.substr(i * 2, 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/** token（base64 / hex / px）→ lx hex，逻辑与 multi.html 的 tokenToHex 一致 */
function tokenToHex(rawToken) {
  const raw = String(rawToken || "").trim();
  if (!raw) return "";
  let bytes = null;
  if (/^[0-9a-f]+$/i.test(raw) && raw.length % 2 === 0) {
    bytes = hexToBytes(raw);
  } else {
    try {
      bytes = base64ToBytes(raw);
    } catch {
      return "";
    }
  }
  if (!bytes || !bytes.length) return "";
  if (bytes.length > 4 && bytes[0] === 0x70 && bytes[1] === 0x6c) {
    return bytesToHex(bytes);
  }
  try {
    return bytesToHex(convertBinToLx(bytes));
  } catch {
    return bytesToHex(bytes);
  }
}

/** token 字段缺 BIN 时，回退读 IndexedDB 里按 tokenId 存的原始 BIN */
function readTokenBinFromDb(tokenId) {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open("xyzw", 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("tokens")) {
          const store = db.createObjectStore("tokens", { keyPath: "id" });
          store.createIndex("by-created", "createdAt");
        }
      };
      req.onerror = () => resolve("");
      req.onsuccess = () => {
        const db = req.result;
        try {
          const getReq = db
            .transaction("tokens", "readonly")
            .objectStore("tokens")
            .get(tokenId);
          getReq.onsuccess = () => {
            const row = getReq.result;
            db.close();
            try {
              if (!row || !row.data) return resolve("");
              const bytes =
                row.data instanceof Uint8Array
                  ? row.data
                  : new Uint8Array(row.data);
              resolve(bytesToHex(convertBinToLx(bytes)));
            } catch {
              resolve("");
            }
          };
          getReq.onerror = () => {
            db.close();
            resolve("");
          };
        } catch {
          resolve("");
        }
      };
    } catch {
      resolve("");
    }
  });
}

function randomScope() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `mg-${bytesToHex(bytes)}`;
}

/* ---------- 回收功能调试页自己留下的隔离存储（multi-game:<scope>:*） ----------
 * 每次「打开/重开」都会随机新 scope，游戏页会在隔离存储里写入脚本缓存等数据；
 * 不清理的话越积越多会把 localStorage 配额占满，导致新窗口报
 * 「缺少有效的 H5 启动会话」。这里只清理本页历史用过的 scope，不动多开工作台的。
 */
const DEBUG_SCOPES_KEY = "gameDebug:scopes";
let currentScope = "";

function removeScopeKeys(scope) {
  if (!scope) return;
  try {
    const prefix = `multi-game:${scope}:`;
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix)) keys.push(key);
    }
    keys.forEach((key) => localStorage.removeItem(key));
  } catch {
    /* ignore */
  }
}

function rememberDebugScope(scope) {
  try {
    const prev = JSON.parse(localStorage.getItem(DEBUG_SCOPES_KEY) || "[]");
    const list = Array.isArray(prev)
      ? prev.filter((s) => typeof s === "string" && s)
      : [];
    const next = [scope, ...list.filter((s) => s !== scope)].slice(0, 3);
    for (const old of list) {
      if (!next.includes(old)) removeScopeKeys(old);
    }
    localStorage.setItem(DEBUG_SCOPES_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

function forgetDebugScope(scope) {
  try {
    const prev = JSON.parse(localStorage.getItem(DEBUG_SCOPES_KEY) || "[]");
    const list = Array.isArray(prev) ? prev : [];
    localStorage.setItem(
      DEBUG_SCOPES_KEY,
      JSON.stringify(list.filter((s) => s !== scope)),
    );
  } catch {
    /* ignore */
  }
}

/* ===================== 抓包解码 ===================== */

/** g_utils.parse 遇到不完整缓冲会 console.log("read eof")，解码时临时静音 */
function parseSilently(bytes) {
  const original = console.log;
  console.log = () => {};
  try {
    return g_utils.parse(bytes, "auto");
  } finally {
    console.log = original;
  }
}

function prettyJson(value) {
  try {
    return JSON.stringify(
      value,
      (key, val) => {
        if (typeof val === "bigint") return val.toString();
        if (val instanceof Uint8Array) return `<bytes ${val.length}>`;
        return val;
      },
      2,
    );
  } catch {
    return String(value);
  }
}

/**
 * 解码一帧 base64 报文。
 * @param {string} b64 base64 原始帧
 * @returns {{cmd: string, code?: number, body: any}} 命令名与消息体
 */
function decodeFrame(b64) {
  let bytes;
  try {
    bytes = base64ToBytes(b64);
  } catch {
    return { cmd: "(base64 解码失败)", body: null };
  }
  try {
    const msg = parseSilently(bytes);
    if (msg && (msg.cmd || msg.resp)) {
      return {
        cmd: String(msg.cmd || msg.resp),
        code: msg.code,
        body: msg.rawData ?? msg.body ?? msg,
      };
    }
  } catch {
    /* 落到下面的文本/hex 兜底 */
  }
  // 心跳/保活空帧（客户端定时发出的 00 字节短帧）：单独命名，默认屏蔽
  if (bytes.length > 0 && bytes.length <= 8 && bytes.every((b) => b === 0x00)) {
    return { cmd: "(心跳帧)", body: `hex: ${bytesToHex(bytes)}` };
  }
  // 文本帧（JSON）兜底
  try {
    const text = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(text);
    return {
      cmd: String(parsed.cmd || parsed.resp || "TEXT"),
      code: parsed.code,
      body: parsed,
    };
  } catch {
    /* ignore */
  }
  return {
    cmd: "(未识别帧)",
    body: `hex: ${bytesToHex(bytes.slice(0, 64))}${bytes.length > 64 ? ` …(${bytes.length}B)` : ""}`,
  };
}

function pushLog(entry) {
  logs.value.push(entry);
  if (logs.value.length > MAX_LOGS) {
    logs.value.splice(0, logs.value.length - MAX_LOGS);
  }
  if (autoScroll.value) {
    nextTick(() => {
      const el = listRef.value;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }
}

function pushMark(text) {
  pushLog({
    id: nextLogId++,
    mark: true,
    time: new Date().toLocaleTimeString(),
    text,
  });
}

function handleFrame(data) {
  const decoded = decodeFrame(data.b64);
  const size = Math.floor((String(data.b64 || "").length * 3) / 4);
  pushLog({
    id: nextLogId++,
    time: new Date(data.ts || Date.now()).toLocaleTimeString(),
    dir: data.dir,
    cmd: decoded.cmd,
    code: decoded.code,
    size,
    pretty: prettyJson(decoded.body),
    open: false,
  });
}

const onMessage = (event) => {
  if (event.origin !== window.location.origin) return;
  const data = event.data;
  if (!data || data.source !== "xyzw-ws-trace" || !data.b64) return;
  if (paused.value) return;
  handleFrame(data);
};

/* ===================== 窗口控制 ===================== */

async function launch() {
  const acc = accounts.value.find((a) => a.id === selectedId.value);
  if (!acc) {
    message.warning("请先选择账号");
    return;
  }
  launching.value = true;
  try {
    let hex = "";
    try {
      hex = tokenToHex(acc.token);
    } catch {
      hex = "";
    }
    if (!hex) hex = await readTokenBinFromDb(acc.id);
    if (!hex) {
      message.warning("该账号没有可用的 BIN 数据（请先在 Token 管理里重新导入）");
      return;
    }
    const scope = randomScope();
    currentScope = scope;
    rememberDebugScope(scope);
    frameSrc.value = `/webgame-alt/index.html?scope=${scope}&bin_id=${encodeURIComponent(acc.id)}&bin_hex=${encodeURIComponent(hex)}`;
    frameKey.value += 1;
    pushMark(`打开窗口：${acc.name}（${scope}）`);
  } finally {
    launching.value = false;
  }
}

function closeFrame() {
  if (!frameSrc.value) return;
  frameSrc.value = "";
  if (currentScope) {
    removeScopeKeys(currentScope);
    forgetDebugScope(currentScope);
    currentScope = "";
  }
  pushMark("关闭窗口");
}

function clearLogs() {
  logs.value = [];
  cmdFilter.value = null;
}

/** 一条日志在复制文本中的格式（带行号） */
function formatLogLine(item, lineNo) {
  if (item.mark) return `\n===== [${lineNo}] ${item.time} ${item.text} =====`;
  return `\n# [${lineNo}] ${item.time} ${item.dir === "out" ? "→" : "←"} ${item.cmd}${item.code ? ` [code ${item.code}]` : ""}\n${item.pretty}`;
}

async function copyLogs() {
  if (!filteredLogs.value.length) {
    message.warning("没有可复制的日志");
    return;
  }
  const text = filteredLogs.value
    .map((item, index) => formatLogLine(item, index + 1))
    .join("\n");
  const ok = await copyText(text);
  if (ok) message.success(`已复制 ${filteredLogs.value.length} 条日志`);
  else message.warning("复制失败，请手动选中日志复制");
}

/** 按行号区间复制当前显示的日志（含起止行；起始留空=第1行，结束留空=最后一行） */
async function copyLogsRange() {
  const total = filteredLogs.value.length;
  if (!total) {
    message.warning("没有可复制的日志");
    return;
  }
  const rawFrom = Math.floor(Number(copyFrom.value) || 1);
  const rawTo = Math.floor(Number(copyTo.value) || total);
  const from = Math.min(total, Math.max(1, rawFrom));
  const to = Math.min(total, Math.max(1, rawTo));
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  const slice = filteredLogs.value.slice(start - 1, end);
  const text = slice
    .map((item, index) => formatLogLine(item, start + index))
    .join("\n");
  const ok = await copyText(text);
  if (ok) message.success(`已复制第 ${start}~${end} 行，共 ${slice.length} 条`);
  else message.warning("复制失败，请手动选中日志复制");
}

// 切换账号时，如果窗口已打开则自动重开（保持单窗口）
watch(selectedId, (id, oldId) => {
  if (id && oldId && frameSrc.value) {
    launch();
  }
});

onMounted(() => {
  loadAccounts();
  window.addEventListener("message", onMessage);
});

onBeforeUnmount(() => {
  window.removeEventListener("message", onMessage);
  stopResize();
});
</script>

<template>
  <div class="game-debug">
    <header class="gd-bar">
      <div class="gd-title">
        <h2>功能调试</h2>
        <span class="gd-sub"
          >单窗口 · 操作游戏时右侧实时解析 WebSocket 接口</span
        >
      </div>
      <div class="gd-actions">
        <n-select
          v-model:value="selectedId"
          :options="accountOptions"
          size="small"
          filterable
          placeholder="选择账号"
          style="width: 210px"
        />
        <n-button
          size="small"
          type="primary"
          :loading="launching"
          :disabled="!selectedId"
          @click="launch"
          >{{ frameSrc ? "重开窗口" : "打开游戏" }}</n-button
        >
        <n-button size="small" :disabled="!frameSrc" @click="closeFrame"
          >关闭</n-button
        >
        <n-button size="small" @click="pushMark('手动打点')">打点</n-button>
        <span class="gd-size-ctl" title="游戏窗口尺寸（可拖拽窗口右下角，或在此手动输入）">
          <span>窗口</span>
          <n-input-number
            v-model:value="draftW"
            size="small"
            :min="WIN_LIMIT.minW"
            :max="WIN_LIMIT.maxW"
            :step="10"
            :show-button="false"
            style="width: 82px"
          />
          <span>×</span>
          <n-input-number
            v-model:value="draftH"
            size="small"
            :min="WIN_LIMIT.minH"
            :max="WIN_LIMIT.maxH"
            :step="10"
            :show-button="false"
            style="width: 92px"
          />
          <n-button size="small" @click="setWinSize(draftW, draftH)"
            >应用</n-button
          >
          <n-button
            size="small"
            quaternary
            @click="setWinSize(WIN_DEFAULT.w, WIN_DEFAULT.h)"
            >重置</n-button
          >
        </span>
      </div>
    </header>

    <div class="gd-body">
      <section class="gd-stage">
        <div
          v-if="frameSrc"
          class="gd-screen"
          :class="{ resizing }"
          :style="{ width: `${winW}px`, height: `${winH}px` }"
        >
          <iframe
            :key="frameKey"
            :src="frameSrc"
            class="gd-frame"
            title="功能调试点游戏窗口"
            allow="clipboard-read; clipboard-write; fullscreen"
          ></iframe>
          <div
            class="gd-resize"
            title="拖拽调整窗口大小"
            @pointerdown="startResize"
          ></div>
        </div>
        <div v-else class="gd-empty">
          <strong>还没有打开游戏窗口</strong>
          <p>
            选一个账号 → 点「打开游戏」；<br />
            进去后在游戏里点各个界面/按钮，右侧会自动列出它调用的接口与参数。
          </p>
        </div>
      </section>

      <section class="gd-panel">
        <div class="gd-tools">
          <n-input
            v-model:value="keyword"
            size="small"
            clearable
            placeholder="过滤 cmd / 内容"
            style="width: 150px"
          />
          <n-select
            v-model:value="dirFilter"
            :options="dirOptions"
            size="small"
            style="width: 130px"
          />
          <n-select
            v-model:value="cmdFilter"
            :options="cmdOptions"
            size="small"
            filterable
            clearable
            placeholder="全部命令"
            style="width: 190px"
          />
          <n-select
            v-model:value="ignoreCmds"
            :options="ignoreOptions"
            size="small"
            multiple
            filterable
            tag
            clearable
            placeholder="屏蔽命令（默认 ack / 聊天 / 心跳）"
            style="width: 210px"
          />
          <span class="gd-opt" title="开启：有新报文时日志自动滚到底部；关闭：停在当前位置方便查看">
            <n-switch v-model:value="autoScroll" size="small" />
            <span>自动滚动</span>
          </span>
          <span
            class="gd-opt"
            title="开启：暂停接收新抓包（已有日志保留，期间新报文会被丢弃）；关闭：继续抓包"
          >
            <n-switch v-model:value="paused" size="small" />
            <span>暂停抓包</span>
          </span>
          <n-button size="small" @click="clearLogs">清空</n-button>
          <n-button size="small" @click="copyLogs">复制</n-button>
          <n-popover trigger="click" placement="bottom-end" :show-arrow="false">
            <template #trigger>
              <n-button size="small" title="按左侧行号复制指定行区间"
                >复制区间</n-button
              >
            </template>
            <div class="gd-copy-range">
              <div class="gd-copy-title">按行号复制当前显示的日志</div>
              <div class="gd-copy-row">
                <span>第</span>
                <n-input-number
                  v-model:value="copyFrom"
                  size="small"
                  :min="1"
                  :max="filteredLogs.length || undefined"
                  :show-button="false"
                  placeholder="起始"
                  style="width: 78px"
                />
                <span>~</span>
                <n-input-number
                  v-model:value="copyTo"
                  size="small"
                  :min="1"
                  :max="filteredLogs.length || undefined"
                  :show-button="false"
                  placeholder="结束"
                  style="width: 78px"
                />
                <span>行</span>
                <n-button size="small" type="primary" @click="copyLogsRange"
                  >复制</n-button
                >
              </div>
              <div class="gd-copy-hint">
                含起止行；起始留空=第 1 行，结束留空=最后一行；当前共
                {{ filteredLogs.length }} 行
              </div>
            </div>
          </n-popover>
        </div>
        <div class="gd-stat">
          共 {{ logs.length }} 条 / 当前显示 {{ filteredLogs.length }} 条 ·
          {{ cmdStatsText }}
          <template v-if="ignoredCount"> · 已屏蔽 {{ ignoredCount }} 条</template>
        </div>
        <div ref="listRef" class="gd-logs">
          <template v-for="(item, index) in filteredLogs" :key="item.id">
            <div v-if="item.mark" class="gd-mark">
              <span class="gd-ln">{{ index + 1 }}</span>
              <span>{{ item.time }}</span>
              <span>{{ item.text }}</span>
            </div>
            <div
              v-else
              class="gd-row"
              :class="[item.dir, { open: item.open }]"
              @click="item.open = !item.open"
            >
              <div class="gd-row-head">
                <span class="gd-ln">{{ index + 1 }}</span>
                <span class="gd-time">{{ item.time }}</span>
                <span class="gd-dir">{{ item.dir === "out" ? "→ 发" : "← 收" }}</span>
                <span class="gd-cmd">{{ item.cmd }}</span>
                <span v-if="item.code" class="gd-code">code {{ item.code }}</span>
                <span class="gd-size">{{ item.size }}B</span>
              </div>
              <pre v-if="item.open" class="gd-json">{{ item.pretty }}</pre>
            </div>
          </template>
          <div v-if="!filteredLogs.length" class="gd-logs-empty">
            {{
              frameSrc
                ? "等待抓包…在左侧游戏里点一下界面就会出日志（点击某行可展开 body）"
                : "打开窗口后这里会出现抓包日志"
            }}
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.game-debug {
  display: flex;
  flex-direction: column;
  gap: 10px;
  height: calc(100vh - 80px);
  min-height: 560px;
  padding: 12px;
  box-sizing: border-box;
}

.gd-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.gd-title h2 {
  margin: 0;
  font-size: 18px;
}

.gd-sub {
  font-size: 12px;
  color: var(--text-secondary, #888);
}

.gd-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.gd-body {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 12px;
}

.gd-stage {
  flex: 0 0 auto;
  max-width: 55%;
  padding: 8px;
  box-sizing: border-box;
  border-radius: 10px;
  overflow: auto;
  background: #05121a;
  border: 1px solid rgba(140, 220, 255, 0.18);
  display: flex;
  align-items: safe center;
  justify-content: safe center;
}

/* 标准竖屏窗口默认 360×640；宽高由 winW/winH 决定，可拖右下角或手动输入 */
.gd-screen {
  position: relative;
  flex: 0 0 auto;
  border-radius: 8px;
  overflow: hidden;
  background: #000;
}

/* 拖拽时为防 iframe 吞掉指针事件，盖一层透明遮罩 */
.gd-screen.resizing::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 4;
  cursor: nwse-resize;
}

.gd-resize {
  position: absolute;
  right: 0;
  bottom: 0;
  z-index: 5;
  width: 18px;
  height: 18px;
  cursor: nwse-resize;
  touch-action: none;
  background: linear-gradient(
    135deg,
    transparent 0 44%,
    rgba(140, 220, 255, 0.6) 44% 54%,
    transparent 54% 64%,
    rgba(140, 220, 255, 0.6) 64% 74%,
    transparent 74%
  );
}

.gd-resize:hover {
  background: linear-gradient(
    135deg,
    transparent 0 44%,
    rgba(200, 240, 255, 0.95) 44% 54%,
    transparent 54% 64%,
    rgba(200, 240, 255, 0.95) 64% 74%,
    transparent 74%
  );
}

.gd-size-ctl {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--text-secondary, #888);
  white-space: nowrap;
}

.gd-frame {
  width: 100%;
  height: 100%;
  border: 0;
  background: #000;
  display: block;
}

.gd-empty {
  padding: 20px;
  text-align: center;
  color: #9fb6c0;
  font-size: 13px;
  line-height: 1.8;
}

.gd-empty p {
  margin: 8px 0 0;
  font-size: 12px;
  color: #7f9aa5;
}

.gd-panel {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  border: 1px solid var(--border-color, #e2e8f0);
  background: var(--card-color, #fff);
  overflow: hidden;
}

.gd-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-color, #eef2f6);
}

.gd-opt {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--text-secondary, #666);
  white-space: nowrap;
  cursor: default;
}

.gd-stat {
  padding: 4px 10px;
  font-size: 12px;
  color: var(--text-secondary, #888);
  border-bottom: 1px solid var(--border-color, #eef2f6);
}

.gd-logs {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px 6px 10px;
  font-family: "JetBrains Mono", Consolas, "Courier New", monospace;
  font-size: 12px;
}

/* 日志行号（当前显示列表的 1 起始序号，过滤/屏蔽后重新编号） */
.gd-ln {
  flex: none;
  min-width: 34px;
  text-align: right;
  color: #94a3b8;
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  user-select: none;
}

.gd-mark {
  display: flex;
  gap: 8px;
  margin: 8px 0;
  padding: 3px 8px;
  border-radius: 6px;
  background: rgba(255, 196, 0, 0.14);
  color: #b7791f;
  font-weight: 600;
}

.gd-row {
  padding: 3px 6px;
  border-radius: 6px;
  cursor: pointer;
  border-left: 3px solid transparent;
}

.gd-row:hover {
  background: rgba(120, 144, 156, 0.1);
}

.gd-row.out {
  border-left-color: #3b82f6;
}

.gd-row.in {
  border-left-color: #10b981;
}

.gd-row-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.gd-time {
  color: #94a3b8;
  flex: none;
}

.gd-dir {
  flex: none;
  color: #64748b;
}

.gd-row.out .gd-dir {
  color: #2563eb;
}

.gd-row.in .gd-dir {
  color: #059669;
}

.gd-cmd {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gd-code {
  flex: none;
  color: #dc2626;
}

.gd-size {
  margin-left: auto;
  flex: none;
  color: #94a3b8;
}

.gd-json {
  margin: 6px 0 4px;
  padding: 8px;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.06);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 320px;
  overflow: auto;
  line-height: 1.5;
}

.gd-logs-empty {
  padding: 26px 12px;
  text-align: center;
  color: var(--text-secondary, #888);
  font-family: system-ui, sans-serif;
  font-size: 13px;
}

@media (max-width: 960px) {
  .gd-body {
    flex-direction: column;
  }

  .gd-stage {
    width: 100%;
    max-width: none;
    height: 70vh;
    flex: none;
  }
}
</style>

<style>
/* 复制区间弹层会 teleport 到 body，scoped 样式不生效，这里用全局样式（类名带 gd- 前缀防冲突） */
.gd-copy-range {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 300px;
  font-size: 12px;
  color: var(--text-secondary, #666);
}

.gd-copy-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary, #333);
}

.gd-copy-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.gd-copy-hint {
  font-size: 12px;
  color: var(--text-secondary, #888);
  line-height: 1.5;
}
</style>
