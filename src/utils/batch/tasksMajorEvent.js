/**
 * 大事件（军团战）排名奖励一键领取
 *
 * 协议来自实机抓包（2026-12-18 21:06，账号 ♪Iain）：
 *   请求：legion_claimwarrankreward { date: "YYYY/MM/DD" }
 *   回执：{ role: { diamond, freeDiamond, statistics: { "war:rank:reward:YYYY/MM/DD": 1 } },
 *           reward: [ { type: 2, itemId: 0, value: 100, ext: 0 } ] }
 *   （每期奖励 100 金砖：reward type=2 / itemId=0；已领后 statistics 会写入 war:rank:reward:<date> = 1）
 *
 * 规则：
 *   · 大事件每月结算一次（结算日均为周日），历史期次可补领；
 *   · 已领判定：role_getroleinfo → role.statistics["war:rank:reward:<date>"]；
 *   · 未参加过 / 无资格 / 已领等会返回业务错误，按“跳过”处理，不中断其它期次。
 *
 * 结算日期（候选期次）来源：
 *   1. 内置排期表（2022/12/25 ~ 2026/11/29，来自实机界面一次列出的全部 49 期）；
 *   2. role.statistics 里出现过的任意新期次（表外新期自动收录）；
 *   3. 从最新日期起按“每月最后一个周日，若距月末 ≤1 天则提前一周”推演后续月份。
 */
import { runWithDailyTaskLock } from "@/utils/dailyTaskState";
import { createRewardAccumulator, formatRewardNames } from "@/utils/itemNames";

/** 实机抓包得到的大事件结算日期（界面列出的全部历史期次） */
const KNOWN_MAJOR_EVENT_DATES = [
  "2022/12/25",
  "2023/01/29",
  "2023/02/26",
  "2023/03/26",
  "2023/04/23",
  "2023/05/28",
  "2023/06/25",
  "2023/07/23",
  "2023/08/27",
  "2023/09/24",
  "2023/10/29",
  "2023/11/26",
  "2023/12/24",
  "2024/01/28",
  "2024/02/25",
  "2024/03/24",
  "2024/04/28",
  "2024/05/26",
  "2024/06/23",
  "2024/07/28",
  "2024/08/25",
  "2024/09/29",
  "2024/10/27",
  "2024/11/24",
  "2024/12/29",
  "2025/01/26",
  "2025/02/23",
  "2025/03/23",
  "2025/04/27",
  "2025/05/25",
  "2025/06/29",
  "2025/07/27",
  "2025/08/24",
  "2025/09/28",
  "2025/10/26",
  "2025/11/23",
  "2025/12/28",
  "2026/01/25",
  "2026/03/01",
  "2026/03/29",
  "2026/04/26",
  "2026/05/24",
  "2026/06/28",
  "2026/07/26",
  "2026/08/23",
  "2026/09/27",
  "2026/10/25",
  "2026/11/29",
];

/** 每期领取之间的间隔（ms），避免触发服务端频控 */
const CLAIM_GAP_MS = 900;

/** 已领标记的 statistics key 前缀 */
const CLAIMED_KEY_PREFIX = "war:rank:reward:";

/** 去掉 "服务器错误: 12345 - " 前缀，只留服务端文案 */
function shortError(error) {
  return String(error?.message || error).replace(
    /^服务器错误:\s*\d+\s*-\s*/,
    "",
  );
}

/** 是否触发了服务端限流 */
function isRateLimited(error) {
  return /200400|太快|频繁/.test(String(error?.message || error));
}

function pad2(num) {
  return String(num).padStart(2, "0");
}

/** Date → "YYYY/MM/DD" */
function formatDate(date) {
  return `${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
}

/**
 * 某月的大事件结算日：该月最后一个周日；
 * 若该周日距月末 ≤1 天（即月末是周日/周一），则提前一周（与历史排期一致）。
 * @param {number} year 年
 * @param {number} monthIndex 0 起始月份
 * @returns {Date} 结算日期
 */
function majorEventDateOfMonth(year, monthIndex) {
  const lastDay = new Date(year, monthIndex + 1, 0);
  const back = lastDay.getDay() % 7; // 周日=0
  const sunday = new Date(year, monthIndex, lastDay.getDate() - back);
  if (lastDay.getDate() - sunday.getDate() <= 1) {
    sunday.setDate(sunday.getDate() - 7);
  }
  return sunday;
}

/**
 * 汇总候选结算日期（降序，新的在前）。
 * @param {object} [statistics] 角色 statistics（含已领记录，可扩充新期次）
 * @returns {string[]} "YYYY/MM/DD" 列表
 */
export function buildMajorEventDates(statistics = {}) {
  const set = new Set(KNOWN_MAJOR_EVENT_DATES);
  for (const key of Object.keys(statistics || {})) {
    if (!key.startsWith(CLAIMED_KEY_PREFIX)) continue;
    const date = key.slice(CLAIMED_KEY_PREFIX.length);
    if (/^\d{4}\/\d{2}\/\d{2}$/.test(date)) set.add(date);
  }

  const sorted = [...set].sort();
  const latest = sorted[sorted.length - 1] || "";
  if (latest) {
    const [latestYear, latestMonth] = latest.split("/").map(Number);
    const now = new Date();
    let year = latestYear;
    let month = latestMonth + 1; // 1 起始的下一个月
    let guard = 0;
    while (guard < 24) {
      guard += 1;
      if (month > 12) {
        month -= 12;
        year += 1;
      }
      if (
        year > now.getFullYear() ||
        (year === now.getFullYear() && month > now.getMonth() + 1)
      ) {
        break;
      }
      const date = formatDate(majorEventDateOfMonth(year, month - 1));
      if (date > latest) set.add(date);
      month += 1;
    }
  }
  return [...set].sort().reverse();
}

/**
 * 创建大事件奖励任务执行器
 * @param {object} deps 批量任务依赖
 * @returns {object} 任务函数集合
 */
export function createTasksMajorEvent(deps) {
  const {
    selectedTokens,
    tokens,
    tokenStatus,
    isRunning,
    shouldStop,
    ensureConnection,
    releaseConnectionSlot,
    connectionQueue,
    batchSettings,
    tokenStore,
    addLog,
    message,
    currentRunningTokenId,
  } = deps;

  /**
   * 一键领取大事件奖励：读 statistics 排除已领期次 → 逐期补领
   * @returns {Promise<void>} 全部账号处理完或用户停止后 resolve
   */
  const batchClaimMajorEventReward = async () => {
    if (isRunning.value || selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;
    const label = "领取大事件奖励";

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;
      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      const log = (text, type = "info") =>
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token?.name || tokenId}: ${text}`,
          type,
        });

      let ownsSlot = false;
      try {
        await runWithDailyTaskLock(tokenId, async () => {
          await ensureConnection(tokenId, 2, (owned) => {
            ownsSlot = owned;
          });
          const send = (cmd, params = {}, timeout = 12000) =>
            tokenStore.sendMessageWithPromise(tokenId, cmd, params, timeout);
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

          // 1) 读角色信息：statistics 里的 war:rank:reward:<date> 即已领记录
          const roleRes = await send("role_getroleinfo", {}, 15000);
          const role = roleRes?.role || {};
          if (!role.legionId) {
            tokenStatus.value[tokenId] = "pending";
            log("角色未加入军团，无法领取大事件奖励，跳过", "warning");
            return;
          }

          const statistics = role.statistics || {};
          const claimed = new Set();
          for (const key of Object.keys(statistics)) {
            if (!key.startsWith(CLAIMED_KEY_PREFIX)) continue;
            const date = key.slice(CLAIMED_KEY_PREFIX.length);
            if (/^\d{4}\/\d{2}\/\d{2}$/.test(date)) claimed.add(date);
          }

          const allDates = buildMajorEventDates(statistics);
          const pending = allDates.filter((date) => !claimed.has(date));
          log(
            `大事件结算共 ${allDates.length} 期，已领 ${claimed.size} 期，待尝试 ${pending.length} 期`,
          );
          if (!pending.length) {
            tokenStatus.value[tokenId] = "completed";
            log("大事件奖励已全部领取，无需操作", "success");
            return;
          }

          const rewardAcc = createRewardAccumulator();
          let success = 0;
          let failed = 0;
          let failDetail = 0;
          let aborted = false;

          for (const date of pending) {
            if (shouldStop.value || aborted) break;
            try {
              const res = await send("legion_claimwarrankreward", { date });
              const rewards = Array.isArray(res?.reward) ? res.reward : [];
              success += 1;
              rewardAcc.add(rewards);
              log(
                `期次 ${date} 领取成功：${formatRewardNames(rewards)}`,
                "success",
              );
            } catch (error) {
              if (isRateLimited(error)) {
                aborted = true;
                log(
                  `连续被服务器限流（200400），本次中止剩余期次：${shortError(error)}`,
                  "warning",
                );
              } else {
                failed += 1;
                // 未参加 / 无资格 / 已领等业务错误：只保留前 3 条明细，避免刷屏
                if (failDetail < 3) {
                  failDetail += 1;
                  log(`期次 ${date} 跳过：${shortError(error)}`);
                }
              }
            }
            await sleep(CLAIM_GAP_MS);
          }

          tokenStatus.value[tokenId] = success ? "completed" : "pending";
          log(
            success
              ? `大事件奖励领取完成：成功 ${success} 期，跳过 ${failed} 期，共获得 ${rewardAcc.format()}`
              : `没有可领取的大事件奖励（尝试 ${pending.length} 期均无资格或已领）`,
            success ? "success" : "warning",
          );
        });
      } catch (error) {
        tokenStatus.value[tokenId] = error.interrupted ? "stopped" : "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token?.name || tokenId} ${label}失败: ${shortError(error)}`,
          type: error.interrupted ? "warning" : "error",
        });
      } finally {
        if (ownsSlot) {
          try {
            tokenStore.closeWebSocketConnection(tokenId);
          } finally {
            releaseConnectionSlot();
          }
        }
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token?.name || tokenId} 连接清理结束 (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    try {
      await Promise.all(taskPromises);
    } finally {
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
    message.success(`批量${label}结束`);
  };

  return { batchClaimMajorEventReward };
}
