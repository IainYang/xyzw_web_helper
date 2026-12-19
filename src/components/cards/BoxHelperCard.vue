<template>
  <MyCard class="bottle-helper" :status-class="{ active: state.isRunning }">
    <template #icon>
      <img :src="iconPath" alt="宝箱图标" />
    </template>
    <template #title>
      <h3>宝箱助手</h3>
    </template>
    <template #badge>
      <span>{{ state.isRunning ? "运行中" : "已停止" }}</span>
    </template>
    <template #default>
      <div class="total-points">
        <span class="label">宝箱总积分：</span>
        <span class="value">{{ totalPoints }}</span>
      </div>
      <!-- 宝箱周达标进度（活动开放时才显示）：数据来自 activity_get / activity_totalrewardnotify -->
      <div v-if="showBoxWeek" class="box-week">
        <div class="bw-head">
          <span class="bw-title">宝箱达标进度</span>
          <span class="bw-round">第 {{ boxWeek.rounds }}/{{ boxWeek.totalRounds }} 轮</span>
        </div>
        <div class="bw-score">
          <span class="bw-now">{{ boxWeek.num }}</span>
          <span class="bw-max">/ {{ maxTierNum }} 积分</span>
          <span v-if="nextTier" class="bw-next"
            >下一档 {{ nextTier.num }} 还差 {{ nextTier.remain }}</span
          >
          <span v-else class="bw-next done">本轮已满，待领完进入下一轮</span>
        </div>
        <div class="bw-bar">
          <div class="bw-fill" :style="{ width: `${roundPercent}%` }"></div>
        </div>
        <div class="bw-tiers">
          <span
            v-for="tier in tierList"
            :key="tier.index"
            class="bw-tier"
            :class="tierState(tier)"
          >
            {{ tier.num }}·{{ tierStateText(tier) }}
          </span>
        </div>
      </div>
      <div class="container">
        <div class="list">
          <div
            class="item"
            v-for="item in boxDataList"
            :key="item.type"
            :data-testid="`box-count-${item.itemId}`"
          >
            <img :src="item.img" :alt="item.type" />
            <div class="box-info">
              <div class="box-type">{{ item.type }}</div>
              <div class="box-count">数量：{{ item.count }}</div>
            </div>
          </div>
        </div>
        <div class="selects">
          <n-select
            v-model:value="type"
            :options="typeOptions"
            :disabled="state.isRunning"
            data-testid="box-type-select"
          />
          <n-input-number
            v-model:value="number"
            :disabled="state.isRunning"
            :min="1"
            :precision="0"
            :show-button="false"
            placeholder="输入开启数量"
            data-testid="box-number-input"
          />
        </div>
      </div>
    </template>
    <template #action>
      <a-button
        v-if="!state.isRunning"
        type="primary"
        secondary
        size="small"
        block
        data-testid="box-open-button"
        @click="handleBoxHelper"
      >
        开启宝箱
      </a-button>
      <a-button
        v-else
        type="error"
        secondary
        size="small"
        block
        data-testid="box-stop-button"
        @click="stopHelper"
      >
        停止
      </a-button>
      <a-button
        type="primary"
        size="small"
        :disabled="state.isRunning"
        data-testid="box-claim-points-button"
        @click="batchclaimboxpointreward"
      >
        {{ claimBoxPointButtonText }}
      </a-button>
    </template>
  </MyCard>
</template>

<script setup>
import { useMessage } from "naive-ui";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { $emit } from "@/stores/events/index.ts";
import { useTokenStore } from "@/stores/tokenStore";
import {
  getClaimableBoxPoints,
  getErrorMessage,
  HELPER_BATCH_DELAY_MS,
  HELPER_COMMAND_TIMEOUT_MS,
  runInventoryVerifiedGameCommand,
} from "@/utils/helperTaskRunner";
import MyCard from "../Common/MyCard.vue";

const tokenStore = useTokenStore();
const message = useMessage();

/* ===================== 宝箱周达标进度 =====================
 * 数据来源：
 *   · activity_get → activity_getresp.activity
 *     - activity[] 中 id=2 为「宝箱达标」配置：data.rounds（总轮数）、data.rewards[].num（档位分数）、openTime/endTime
 *     - myTotalInfo["2"] = { num: 本轮积分, rounds: 当前轮次, complete: { 档位索引: 1 } 已领记录 }
 *   · activity_totalrewardnotify（开箱加分时服务端主动推送，只带 myTotalInfo）
 * 仅当宝箱达标活动在开放时间内（宝箱周）才展示。
 */
const BOX_WEEK_ACT_ID = 2;
const DEFAULT_TIERS = [1000, 2000, 4000, 6000, 8000];

const boxWeek = ref({
  loaded: false,
  totalRounds: 4,
  tiers: [],
  openTime: 0,
  endTime: 0,
  num: 0,
  rounds: 1,
  complete: {},
});

/** 解析活动响应或推送，合并到 boxWeek */
function applyActivityBody(body) {
  if (!body) return;
  const act = body.activity || body;
  if (!act) return;

  const confList = Array.isArray(act.activity) ? act.activity : null;
  const conf = confList
    ? confList.find((a) => Number(a?.id) === BOX_WEEK_ACT_ID)
    : null;
  if (conf) {
    const data = conf.data || {};
    if (Number(data.rounds) > 0) {
      boxWeek.value.totalRounds = Number(data.rounds);
    }
    if (Array.isArray(data.rewards) && data.rewards.length) {
      boxWeek.value.tiers = data.rewards;
    }
    const openAt = conf.openTime ? new Date(conf.openTime).getTime() : 0;
    const endAt = conf.endTime ? new Date(conf.endTime).getTime() : 0;
    if (openAt) boxWeek.value.openTime = openAt;
    if (endAt) boxWeek.value.endTime = endAt;
  }

  const info = act.myTotalInfo?.[String(BOX_WEEK_ACT_ID)];
  if (info) {
    boxWeek.value.num = Number(info.num) || 0;
    boxWeek.value.rounds = Number(info.rounds) || 1;
    boxWeek.value.complete = info.complete || {};
    boxWeek.value.loaded = true;
  }
}

function resetBoxWeek() {
  boxWeek.value = {
    loaded: false,
    totalRounds: 4,
    tiers: [],
    openTime: 0,
    endTime: 0,
    num: 0,
    rounds: 1,
    complete: {},
  };
}

/** 宝箱达标活动是否开放：优先用配置时间，配置未取到时退回三周活动周历（黑市→招募→宝箱） */
const boxWeekOpen = computed(() => {
  const { openTime, endTime } = boxWeek.value;
  const now = Date.now();
  if (openTime && endTime) return now >= openTime && now <= endTime;
  const start = new Date("2025-12-12T12:00:00").getTime();
  const week = 7 * 24 * 60 * 60 * 1000;
  const elapsed = now - start;
  if (elapsed < 0) return false;
  return elapsed % (3 * week) >= 2 * week;
});

const showBoxWeek = computed(() => boxWeekOpen.value);

/** 档位列表（带 0 起始索引） */
const tierList = computed(() => {
  const list = boxWeek.value.tiers;
  if (Array.isArray(list) && list.length) {
    return list.map((tier, index) => ({
      index,
      num: Number(tier?.num) || 0,
    }));
  }
  return DEFAULT_TIERS.map((num, index) => ({ index, num }));
});

const maxTierNum = computed(() => {
  const last = tierList.value[tierList.value.length - 1];
  return last ? last.num : 8000;
});

const roundPercent = computed(() =>
  Math.min(100, Math.round((boxWeek.value.num / (maxTierNum.value || 1)) * 100)),
);

/**
 * 本轮是否已领该档：
 * complete 的 key 是 0 起始档位索引；跨轮时 complete 可能保留上一轮记录，
 * 因此还要求本轮积分已达到该档（num >= 档位分数）才算「本轮已领」。
 */
function isTierClaimed(tier) {
  return (
    Boolean(boxWeek.value.complete?.[String(tier.index)]) &&
    boxWeek.value.num >= tier.num
  );
}

function tierState(tier) {
  if (isTierClaimed(tier)) return "claimed";
  if (boxWeek.value.num >= tier.num) return "ready";
  return "locked";
}

function tierStateText(tier) {
  const state = tierState(tier);
  if (state === "claimed") return "已领";
  if (state === "ready") return "可领";
  return "未达";
}

/** 下一档（第一个尚未达到分数要求的档位） */
const nextTier = computed(() => {
  const num = boxWeek.value.num;
  for (const tier of tierList.value) {
    if (num < tier.num) {
      return { ...tier, remain: tier.num - num };
    }
  }
  return null;
});

/** 主动拉取一次活动数据（已连接时才发，失败静默等待事件推送） */
async function refreshBoxWeek() {
  const tokenId = tokenStore.selectedToken?.id;
  if (!tokenId) return;
  try {
    if (tokenStore.getWebSocketStatus?.(tokenId) !== "connected") return;
    await tokenStore.sendMessageWithPromise(tokenId, "activity_get", {}, 10000);
  } catch {
    /* 忽略：事件到达时会自动更新 */
  }
}

/** 当前选中 token 的活动事件 → 更新进度 */
function onActivityEvent(data) {
  if (!data) return;
  const currentId = tokenStore.selectedToken?.id;
  if (!currentId || data.tokenId !== currentId) return;
  applyActivityBody(data.body);
}

onMounted(() => {
  $emit.on("activity_getresp", onActivityEvent);
  $emit.on("activity_totalrewardnotify", onActivityEvent);
  refreshBoxWeek();
});

onBeforeUnmount(() => {
  $emit.off("activity_getresp", onActivityEvent);
  $emit.off("activity_totalrewardnotify", onActivityEvent);
});

watch(
  () => tokenStore.selectedToken?.id,
  () => {
    resetBoxWeek();
    refreshBoxWeek();
  },
);

const iconPath = computed(() => `${import.meta.env.BASE_URL}box/zsbx.png`);

const roleInfo = computed(() => tokenStore.gameData?.roleInfo || null);

const boxDataList = computed(() => {
  const getImgPath = (path) =>
    import.meta.env.BASE_URL + path.replace(/^\//, "");
  return [
    {
      type: "木质宝箱",
      itemId: 2001,
      img: getImgPath("/box/mzbx.png"),
      count: roleInfo.value?.role?.items?.[2001]?.quantity || 0,
    },
    {
      type: "青铜宝箱",
      itemId: 2002,
      img: getImgPath("/box/qtbx.png"),
      count: roleInfo.value?.role?.items?.[2002]?.quantity || 0,
    },
    {
      type: "黄金宝箱",
      itemId: 2003,
      img: getImgPath("/box/hjbx.png"),
      count: roleInfo.value?.role?.items?.[2003]?.quantity || 0,
    },
    {
      type: "铂金宝箱",
      itemId: 2004,
      img: getImgPath("/box/bjbx.png"),
      count: roleInfo.value?.role?.items?.[2004]?.quantity || 0,
    },
    {
      type: "钻石宝箱",
      itemId: 2005,
      img: getImgPath("/box/zsbx.png"),
      count: roleInfo.value?.role?.items?.[2005]?.quantity || 0,
    },
  ];
});

// 宝箱周积分：木质 1 / 青铜 10 / 黄金 20 / 铂金 50（钻石宝箱不计入宝箱周积分）
const totalPoints = computed(() => {
  const wooden = roleInfo.value?.role?.items?.[2001]?.quantity || 0;
  const bronze = roleInfo.value?.role?.items?.[2002]?.quantity || 0;
  const gold = roleInfo.value?.role?.items?.[2003]?.quantity || 0;
  const platinum = roleInfo.value?.role?.items?.[2004]?.quantity || 0;

  return wooden * 1 + bronze * 10 + gold * 20 + platinum * 50;
});

const claimableBoxPoints = computed(() =>
  getClaimableBoxPoints(roleInfo.value),
);
const claimBoxPointButtonText = computed(() =>
  claimableBoxPoints.value > 1000
    ? `领取${claimableBoxPoints.value}宝箱积分`
    : "领取宝箱积分",
);

const type = ref(2001);
const typeOptions = [
  { label: "木质宝箱", value: 2001 },
  { label: "青铜宝箱", value: 2002 },
  { label: "黄金宝箱", value: 2003 },
  { label: "铂金宝箱", value: 2004 },
  { label: "钻石宝箱", value: 2005 },
];

/** 自定义开启数量（正整数，最多不超过当前所选宝箱的拥有数量） */
const number = ref(10);
const selectedBoxCount = computed(
  () => boxDataList.value.find((item) => item.itemId === type.value)?.count || 0,
);

const state = ref({
  isRunning: false,
});
/** 中途停止标记：运行中点击「停止」后置 true，循环在下一批发请求前退出 */
const stopRequested = ref(false);
const stopHelper = () => {
  if (!state.value.isRunning) return;
  stopRequested.value = true;
};

const batchclaimboxpointreward = async () => {
  if (!tokenStore.selectedToken) {
    message.warning("请先选择Token");
    return;
  }
  const tokenId = tokenStore.selectedToken.id;
  await tokenStore.sendMessage(tokenId, "item_batchclaimboxpointreward");
  await new Promise((r) => setTimeout(r, 500));
  await tokenStore.sendMessage(tokenId, "role_getroleinfo");
  // 刷新宝箱周达标进度（领取后 complete 会变化）
  tokenStore.sendMessage(tokenId, "activity_get");
  message.success("宝箱积分领取完毕");
};

const handleBoxHelper = async () => {
  if (state.value.isRunning) {
    return;
  }

  if (!tokenStore.selectedToken) {
    message.warning("请先选择Token");
    return;
  }

  const selectedType = type.value;
  const selectedNumber = Math.floor(Number(number.value));
  const ownedCount = selectedBoxCount.value;

  if (!Number.isFinite(selectedNumber) || selectedNumber < 1) {
    message.warning("请输入大于 0 的整数数量");
    return;
  }
  if (roleInfo.value && selectedNumber > ownedCount) {
    message.warning(`库存不足：当前只有 ${ownedCount} 个，无法开启 ${selectedNumber} 个`);
    return;
  }

  const tokenId = tokenStore.selectedToken.id;
  state.value.isRunning = true;
  stopRequested.value = false;
  message.info("宝箱开启中");

  try {
    const result = await runInventoryVerifiedGameCommand({
      tokenStore,
      tokenId,
      cmd: "item_openbox",
      itemId: selectedType,
      total: selectedNumber,
      timeout: HELPER_COMMAND_TIMEOUT_MS,
      delayMs: HELPER_BATCH_DELAY_MS,
      createParams: (amount) => ({ itemId: selectedType, number: amount }),
      queryInventory: () => tokenStore.sendGetRoleInfo(tokenId),
      shouldStop: () => stopRequested.value,
    });

    await tokenStore.sendMessage(tokenId, "role_getroleinfo");
    // 更新活动进度
    tokenStore.sendMessage(tokenId, "activity_get");
    if (result?.stopped) {
      message.info(
        `宝箱开启已停止：已开启 ${result.completed}/${selectedNumber} 个`,
      );
    } else {
      message.success("宝箱开启完毕");
    }
  } catch (error) {
    message.error(`宝箱开启失败：${getErrorMessage(error)}`);
  } finally {
    state.value.isRunning = false;
    stopRequested.value = false;
  }
};
</script>

<style scoped lang="scss">
.container {
  padding: 10px 0;
  display: flex;
  flex-direction: column;

  .list {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px 4px;
    flex-wrap: wrap;

    .item {
      display: flex;
      flex-direction: column;
      align-items: center;
      flex: 1 1 0;
      min-width: 0;

      > img {
        width: 40px;
        height: 40px;
      }

      .box-info {
        display: flex;
        flex-direction: column;
        align-items: center;

        .box-type {
          font-weight: bold;
          margin-top: 4px;
        }

        .box-count {
          margin-top: 2px;
          color: #666;
        }
      }
    }
  }

  .selects {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-top: 12px;

    > * {
      flex: 1;
      min-width: 0;
    }
  }

  .total-points {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 2px;
    padding: 2px;
    background: var(--bg-tertiary);
    border-radius: var(--border-radius-medium);

    .label {
      color: var(--text-secondary);
      font-size: var(--font-size-sm);
    }

    .value {
      color: var(--text-primary);
      font-size: var(--font-size-md);
      font-weight: var(--font-weight-semibold);
    }
  }

  /* 宝箱周达标进度 */
  .box-week {
    margin-top: 8px;
    padding: 8px 10px;
    border-radius: var(--border-radius-medium);
    background: var(--bg-tertiary);
    display: flex;
    flex-direction: column;
    gap: 6px;

    .bw-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;

      .bw-title {
        color: var(--text-primary);
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-semibold);
      }

      .bw-round {
        color: var(--text-secondary);
        font-size: var(--font-size-xs, 12px);
        padding: 1px 6px;
        border-radius: 8px;
        background: var(--bg-secondary, rgba(0, 0, 0, 0.05));
      }
    }

    .bw-score {
      display: flex;
      align-items: baseline;
      gap: 4px;
      flex-wrap: wrap;
      font-size: var(--font-size-xs, 12px);
      color: var(--text-secondary);

      .bw-now {
        color: var(--text-primary);
        font-size: 16px;
        font-weight: var(--font-weight-semibold);
      }

      .bw-next {
        margin-left: auto;
        color: var(--text-secondary);

        &.done {
          color: var(--success-color, #18a058);
        }
      }
    }

    .bw-bar {
      height: 6px;
      border-radius: 3px;
      overflow: hidden;
      background: var(--bg-secondary, rgba(0, 0, 0, 0.08));

      .bw-fill {
        height: 100%;
        border-radius: 3px;
        background: linear-gradient(90deg, #f5a623, #ffd166);
        transition: width 0.3s ease;
      }
    }

    .bw-tiers {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;

      .bw-tier {
        font-size: 11px;
        line-height: 1;
        padding: 3px 6px;
        border-radius: 6px;
        white-space: nowrap;
        color: var(--text-secondary);
        background: var(--bg-secondary, rgba(0, 0, 0, 0.05));

        &.claimed {
          color: #18a058;
          background: rgba(24, 160, 88, 0.12);
        }

        &.ready {
          color: #d97706;
          background: rgba(217, 119, 6, 0.15);
          font-weight: 600;
        }

        &.locked {
          opacity: 0.7;
        }
      }
    }
  }
}
</style>
