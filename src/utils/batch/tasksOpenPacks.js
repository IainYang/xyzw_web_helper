/**
 * 一键开启随机碎片 / 福袋 / 礼包
 *
 * 协议来自实机抓包（2026-12-18 22:13，账号 ♪Iain）：
 *   item_openpack { itemId, number, index: 0 }
 *   → item_openboxresp { role: { items: { 消耗物品: null, 产出: { quantity } } }, reward: [...] }
 *   其中 number 可一次传背包全部数量，index 固定 0；回执的物品耗尽显示为 null。
 *
 * 物品 id（实机核对）：
 *   37005 怪异礼包 / 36001 蟠桃礼包 / 3002 金砖福袋 / 3005 随机紫将碎片 /
 *   3006 随机橙将碎片 / 3007 随机红将碎片 / 3008 精铁福袋 / 3009 进阶石福袋 /
 *   3010 晶石福袋 / 3011 白玉福袋 / 3012 扳手福袋
 */
import { runWithDailyTaskLock } from "@/utils/dailyTaskState";
import { itemName } from "@/utils/itemNames";

/** 可一键开启的物品（顺序与实机开包一致） */
const PACK_ITEMS = [
  { itemId: 37005, name: "怪异礼包" },
  { itemId: 36001, name: "蟠桃礼包" },
  { itemId: 3002, name: "金砖福袋" },
  { itemId: 3005, name: "随机紫将碎片" },
  { itemId: 3006, name: "随机橙将碎片" },
  { itemId: 3007, name: "随机红将碎片" },
  { itemId: 3008, name: "精铁福袋" },
  { itemId: 3009, name: "进阶石福袋" },
  { itemId: 3010, name: "晶石福袋" },
  { itemId: 3011, name: "白玉福袋" },
  { itemId: 3012, name: "扳手福袋" },
];

/** 两次开包之间的间隔（ms） */
const OPEN_GAP_MS = 700;

function shortError(error) {
  return String(error?.message || error).replace(
    /^服务器错误:\s*\d+\s*-\s*/,
    "",
  );
}

function isRateLimited(error) {
  return /200400|太快|频繁/.test(String(error?.message || error));
}

/**
 * 奖励摘要：按 type + itemId 合并，按数量降序最多展示 max 项。
 * 开礼包一次可能返回几百条碎片奖励，避免日志刷屏。
 * @param {Array<{type?:number,itemId?:number,value?:number}>} reward 回执 reward
 * @param {number} [max] 最多展示项数
 * @returns {string} 可读文本
 */
function rewardBrief(reward, max = 8) {
  if (!Array.isArray(reward) || reward.length === 0) return "无奖励";
  const merged = new Map();
  for (const item of reward) {
    const type = Number(item?.type ?? 0);
    const id = Number(item?.itemId ?? 0);
    const value = Number(item?.value ?? 0);
    if (!value) continue;
    const key = `${type}:${id}`;
    merged.set(key, (merged.get(key) || 0) + value);
  }
  if (!merged.size) return "无奖励";
  const entries = [...merged.entries()]
    .map(([key, value]) => {
      const [type, id] = key.split(":").map(Number);
      // type2 / itemId0 = 金砖；type1 / itemId0 = 礼包附带的经验（不是金砖）
      const name =
        type === 2 && id === 0
          ? "金砖"
          : type === 1 && id === 0
            ? "经验"
            : itemName(id);
      return { name, value: Math.round(value * 100) / 100 };
    })
    .sort((a, b) => b.value - a.value);
  const text = entries
    .slice(0, max)
    .map((entry) => `${entry.name}x${entry.value}`)
    .join("、");
  return entries.length > max ? `${text} 等共${entries.length}项` : text;
}

/**
 * 创建「一键开启随机碎片 / 福袋 / 礼包」任务执行器
 * @param {object} deps 批量任务依赖
 * @returns {object} 任务函数集合
 */
export function createTasksOpenPacks(deps) {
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

  /** 一键把背包里的随机碎片 / 福袋 / 礼包全部开启 */
  const batchOpenGiftPacks = async () => {
    if (isRunning.value || selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;
    const label = "开随机碎片/福袋/礼包";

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
          const send = (cmd, params = {}, timeout = 15000) =>
            tokenStore.sendMessageWithPromise(tokenId, cmd, params, timeout);
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

          // 1) 读背包数量，筛选出可开启的物品
          const roleRes = await send("role_getroleinfo", {}, 15000);
          const items = roleRes?.role?.items || {};
          const todo = PACK_ITEMS.map((pack) => ({
            ...pack,
            count: Number(items[String(pack.itemId)]?.quantity || 0),
          })).filter((pack) => pack.count > 0);

          if (!todo.length) {
            tokenStatus.value[tokenId] = "completed";
            log("背包里没有可开启的随机碎片 / 福袋 / 礼包，跳过", "warning");
            return;
          }
          log(
            `待开启 ${todo.length} 种：${todo
              .map((pack) => `${pack.name}x${pack.count}`)
              .join("、")}`,
          );

          const allRewards = [];
          let openedKinds = 0;
          let openedCount = 0;
          let failed = 0;
          let aborted = false;

          const openOnce = (itemId, number) =>
            send(
              "item_openpack",
              { itemId, number, index: 0 },
              20000,
            );

          // 2) 逐个物品一次开完（number = 背包全部数量）
          for (const pack of todo) {
            if (shouldStop.value || aborted) break;
            try {
              const res = await openOnce(pack.itemId, pack.count);
              const rewards = Array.isArray(res?.reward) ? res.reward : [];
              allRewards.push(...rewards);
              openedKinds += 1;
              openedCount += pack.count;
              log(
                `${pack.name} x${pack.count} 开启成功，获得：${rewardBrief(rewards)}`,
                "success",
              );
            } catch (error) {
              if (isRateLimited(error)) {
                // 限流：等待后重试一次，仍失败则中止该账号剩余物品
                await sleep(1500);
                try {
                  const res = await openOnce(pack.itemId, pack.count);
                  const rewards = Array.isArray(res?.reward)
                    ? res.reward
                    : [];
                  allRewards.push(...rewards);
                  openedKinds += 1;
                  openedCount += pack.count;
                  log(
                    `${pack.name} x${pack.count} 开启成功，获得：${rewardBrief(rewards)}`,
                    "success",
                  );
                } catch (retryError) {
                  aborted = true;
                  failed += 1;
                  log(
                    `${pack.name} 开启被限流（200400），中止剩余物品：${shortError(retryError)}`,
                    "warning",
                  );
                }
              } else {
                failed += 1;
                log(
                  `${pack.name} 开启失败：${shortError(error)}`,
                  "warning",
                );
              }
            }
            await sleep(OPEN_GAP_MS);
          }

          tokenStatus.value[tokenId] = openedKinds ? "completed" : "pending";
          log(
            openedKinds
              ? `开启完成：共开启 ${openedKinds} 种 ${openedCount} 个，合计获得：${rewardBrief(allRewards, 10)}`
              : `没有成功开启任何物品${failed ? `（失败 ${failed} 种）` : ""}`,
            openedKinds ? "success" : "warning",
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

  return { batchOpenGiftPacks };
}
