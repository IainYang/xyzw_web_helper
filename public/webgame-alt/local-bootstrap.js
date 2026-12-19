/**
 * 本地引导层（在 session-gate.js / viewport-sync.js 之前加载）
 *
 * 新版 game 包自带一套 “H5 授权后端” 协议（/api/h5/sessions/*、
 * /api/h5/features/*），用于下发账号 BIN 与功能脚本；本仓库没有该后端。
 * 此脚本在页面本地补齐协议，从而跳过 opener 握手与服务端授权：
 *
 * 1. 拦截 /api/h5/ 开头的 fetch，返回本地构造的合法响应；
 * 2. 将账号 BIN（localStorage 中以 hex 存放）转成 base64 作为
 *    accountBase64，交给 runtime-patch/server-switch 提交 login/authuser；
 * 3. 预写 sessionStorage 会话，让 session-gate 直接命中缓存分支；
 * 4. 多账号（?scope=mg-xxx&bin_id=xxx）额外安装存储隔离桥
 *    （复用 multi-game-storage-bridge.js），并上报启动状态给父窗口。
 *
 * 单账号取不到 BIN 时保持原样（交给 session-gate 的原生失败提示）。
 */
(function initializeLocalH5Bridge(root) {
  "use strict";

  const SESSION_KEY = "xyfb_h5_session_v1";
  const SCOPE_PATTERN = /^mg-[a-f0-9]{32}$/;
  // 本地会话统一使用远超校验窗口（15 分钟）的过期时间。
  const FAR_FUTURE_MS = Date.now() + 3650 * 24 * 60 * 60 * 1000;

  // 安装隔离桥前先记住原生 Storage 方法与底层 localStorage：
  // 桥会改写 Storage.prototype（实例方法被代理到当前 scope），
  // 回收其它 scope 数据时必须绕开代理直接操作底层。
  const rawLocalStorage = root.localStorage;
  const rawStorageApi = (() => {
    try {
      const proto = root.Storage && root.Storage.prototype;
      if (!proto) return null;
      return {
        removeItem: proto.removeItem,
        key: proto.key,
        getLength: Object.getOwnPropertyDescriptor(proto, "length")?.get,
      };
    } catch {
      return null;
    }
  })();

  const search = new URLSearchParams(root.location.search);
  const scopes = search.getAll("scope");
  const binIds = search.getAll("bin_id");
  const scope = scopes.length === 1 ? scopes[0] : "";
  const requestedBinId = binIds.length === 1 ? binIds[0] : "";
  // 父页面可以直接把 BIN 以 hex 传进来，避免依赖跨窗口 localStorage 播种
  const inlineHex = String(search.get("bin_hex") || "").trim();
  // 带 scope 视为多账号帧；否则为单账号（直接打开 game/index.html）。
  const isMulti = Boolean(scope);

  function postToParent(type, code) {
    try {
      if (root.parent && root.parent !== root) {
        root.parent.postMessage(
          {
            channel: "multi-game",
            version: 1,
            type,
            scope,
            ...(code ? { code } : {}),
          },
          root.location.origin,
        );
      }
    } catch {
      // 独立打开（非 iframe）时忽略。
    }
  }

  /**
   * 渲染致命错误页。
   * 第二行带上具体原因，方便手机上直接截图定位（读种子 / BIN 解码 / 装隔离补丁）。
   * @param {string} [reason] 真实原因
   */
  function renderFatalText(reason) {
    const render = () => {
      if (root.document?.body) {
        root.document.body.style.whiteSpace = "pre-wrap";
        root.document.body.textContent =
          "游戏账号隔离初始化失败" + (reason ? `\n${reason}` : "");
      }
    };
    if (root.document?.body) render();
    else
      root.document?.addEventListener("DOMContentLoaded", render, {
        once: true,
      });
  }

  function sceneReady() {
    try {
      const cc = root.cc;
      if (cc?.director?.getScene?.()) return true;
      return Boolean(cc?.renderer?.canvas);
    } catch {
      return false;
    }
  }

  function hexToBase64(value) {
    if (!/^(?:[0-9a-fA-F]{2})+$/.test(value)) throw new Error("invalid bin");
    let binary = "";
    for (let index = 0; index < value.length; index += 2) {
      binary += String.fromCharCode(
        parseInt(value.slice(index, index + 2), 16),
      );
    }
    return btoa(binary);
  }

  // 解析账号 BIN：多账号读带 scope 前缀的种子，单账号读原始键。
  function resolveBin() {
    if (isMulti) {
      if (!SCOPE_PATTERN.test(scope) || !requestedBinId) return null;
      const prefix = `multi-game:${scope}:`;
      const raw = root.localStorage;
      // 先看 URL 内联的 bin_hex：这是我们多开时的主通道，
      // 不能因为隔离存储里没有种子就直接判失败
      if (inlineHex) return { binId: requestedBinId, hex: inlineHex };
      if (raw.getItem(`${prefix}current_bin_id`) !== requestedBinId) {
        return null;
      }
      const hex = raw.getItem(`${prefix}bin_data_${requestedBinId}`);
      return hex ? { binId: requestedBinId, hex } : null;
    }
    const binId = root.localStorage.getItem("current_bin_id");
    if (!binId) return null;
    const hex = root.localStorage.getItem(`bin_data_${binId}`);
    return hex ? { binId, hex } : null;
  }

  // 配置开关：skipH5Auth=false 时完全不接管 /api/h5/*，交给官方 session-gate
  const skipH5Auth = root.ALT_CONFIG
    ? root.ALT_CONFIG.skipH5Auth !== false
    : true;
  if (!skipH5Auth) return;

  // ── deviceId 兜底 ──────────────────────────────────────────────
  // 实测（2026-12-18）：历史 multi-game scope 把 localStorage 配额写满后，
  // session-gate 写 xyfb_h5_device_id 会抛 QuotaExceeded → deviceId 为空 →
  // 直接报「缺少有效的 H5 启动会话，请从角色管理页面重新打开。」
  // 这里提前预置 deviceId；写不进去时回收其它 scope 的隔离数据再重试。
  const DEVICE_ID_KEY = "xyfb_h5_device_id";

  /** 回收底层 localStorage 中除 keepScope 外的 multi-game 隔离数据 */
  function pruneOtherScopes(keepScope) {
    if (!rawStorageApi || typeof rawStorageApi.key !== "function") return 0;
    try {
      const keys = [];
      const len = Number(rawStorageApi.getLength?.call(rawLocalStorage) || 0);
      for (let i = 0; i < len; i += 1) {
        const key = rawStorageApi.key.call(rawLocalStorage, i);
        if (!key || !key.startsWith("multi-game:")) continue;
        if (keepScope && key.startsWith(`multi-game:${keepScope}:`)) continue;
        keys.push(key);
      }
      for (const key of keys) {
        rawStorageApi.removeItem.call(rawLocalStorage, key);
      }
      return keys.length;
    } catch {
      return 0;
    }
  }

  function ensureDeviceId() {
    try {
      const current = root.localStorage.getItem(DEVICE_ID_KEY) || "";
      if (/^[A-Za-z0-9_-]{16,128}$/.test(current)) return;
      let id = "";
      const chars =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
      for (let i = 0; i < 32; i += 1) {
        id += chars.charAt(Math.floor(Math.random() * chars.length));
      }
      try {
        root.localStorage.setItem(DEVICE_ID_KEY, id);
        return;
      } catch {
        // 配额已满：回收其它 scope 的数据（保留当前 scope）后重试
      }
      pruneOtherScopes(isMulti ? scope : "");
      try {
        root.localStorage.setItem(DEVICE_ID_KEY, id);
      } catch {
        /* 仍写不进就交给 session-gate 的原生提示 */
      }
    } catch {
      /* ignore */
    }
  }

  const bin = resolveBin();
  if (!bin) {
    // 多账号缺种子：立即上报 fatal，避免父窗口长时间超时。
    if (isMulti) {
      renderFatalText(
        `读取不到账号种子（scope=${scope || "空"}，bin_id=${requestedBinId || "空"}，inline=${inlineHex ? "有" : "无"}）`,
      );
      postToParent("fatal", "bridge-install-failed");
    }
    return;
  }
  let accountBase64;
  try {
    accountBase64 = hexToBase64(bin.hex);
  } catch (error) {
    if (isMulti) {
      renderFatalText(`BIN 解码失败：${error?.message || error}`);
      postToParent("fatal", "bridge-install-failed");
    }
    return;
  }

  // 1) 预写会话，使 session-gate 命中缓存分支，不再等待 opener 握手。
  //    session-gate 只读取固定键 xyfb_h5_session_v1，且会话内容与实际
  //    账号无关（账号通过每个 iframe 的 fetch 桩闭包下发），故统一写默认键。
  const cookieSeed = (isMulti ? scope.replace(/[^a-z0-9]/gi, "") : bin.binId)
    .padEnd(16, "0")
    .slice(0, 64);
  const session = {
    expiresAt: FAR_FUTURE_MS,
    cookieName: `XYFB_H5_${cookieSeed}`,
    heartbeatIntervalSeconds: 300,
    serverId: "",
  };
  const sessionJson = JSON.stringify(session);
  try {
    root.sessionStorage.setItem(SESSION_KEY, sessionJson);
  } catch (error) {
    // 多开时 sessionStorage（每标签 5MB）很容易被前面的实例写满，
    // 这里做内存兜底：让 session-gate 依然能通过 getItem 读到合法会话。
    try {
      root.sessionStorage.removeItem(SESSION_KEY);
      root.sessionStorage.setItem(SESSION_KEY, sessionJson);
    } catch {
      var storageRef = root.sessionStorage;
      var originalGet = storageRef.getItem.bind(storageRef);
      var originalRemove = storageRef.removeItem.bind(storageRef);
      try {
        Object.defineProperty(storageRef, "getItem", {
          configurable: true,
          value: function (key) {
            return key === SESSION_KEY ? sessionJson : originalGet(key);
          },
        });
        Object.defineProperty(storageRef, "removeItem", {
          configurable: true,
          value: function (key) {
            if (key === SESSION_KEY) return;
            originalRemove(key);
          },
        });
      } catch {
        /* 兜底失败就只能依赖 session-gate 的原生提示 */
      }
    }
  }

  // 2) 拦截 /api/h5/ 授权接口，返回本地构造的合法响应。
  const nativeFetch = root.fetch;
  root.fetch = function patchedFetch(input) {
    let url = "";
    try {
      url = String(typeof input === "string" ? input : input?.url || "");
    } catch {
      // 非 URL 形态的请求直接放行。
    }
    if (url.indexOf("/api/h5/") === -1) {
      return nativeFetch.apply(this, arguments);
    }
    const respond = (data) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ success: true, data }),
      });
    if (url.startsWith("/api/h5/sessions/context")) {
      return respond({
        accountBase64,
        filename: `${bin.binId}.bin`,
        scripts: [],
      });
    }
    if (url.startsWith("/api/h5/sessions/heartbeat")) {
      return respond({ expiresAt: FAR_FUTURE_MS });
    }
    if (url.startsWith("/api/h5/features/")) {
      // 空功能脚本：游戏内工具面板不加载，游戏本体不受影响。
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve("/* local: feature disabled */"),
      });
    }
    return respond({});
  };

  // 3) 多账号需要按 scope 隔离 localStorage；单账号直接使用原始存储。
  if (isMulti) {
    // 内联 hex 时不写隔离存储：账号来自 URL，写种子只会白占配额
    const bridge = root.MultiGameStorageBridge;
    try {
      if (!bridge?.install) throw new Error("storage bridge unavailable");
      bridge.install(root, scope);
      // 有内联 hex 时账号不依赖隔离存储，种子写不进去也不影响登录
      if (
        !inlineHex &&
        root.localStorage.getItem("current_bin_id") !== bin.binId
      ) {
        throw new Error("account seed missing after install");
      }
    } catch (error) {
      renderFatalText(`隔离补丁安装失败：${error?.message || error}`);
      postToParent("fatal", "bridge-install-failed");
      return;
    }
    root.__MULTI_GAME_BRIDGE_READY__ = { scope, binId: bin.binId };

    // 4) 轮询游戏场景，就绪后向父窗口上报 ready（等价旧版 boot 完成后上报）。
    const startedAt = Date.now();
    const pollReady = () => {
      if (sceneReady()) {
        postToParent("ready");
        return;
      }
      if (Date.now() - startedAt < 180_000) {
        root.setTimeout(pollReady, 1000);
      }
    };
    root.setTimeout(pollReady, 1000);
  }

  // 5) 无论单账号还是多开，都在 session-gate 运行前保证 deviceId 可读
  ensureDeviceId();
})(globalThis);
