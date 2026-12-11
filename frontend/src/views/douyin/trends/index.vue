<!--
  趋势分析

  ## 这个页面的核心逻辑（重做过）

  原来它只有「时间范围」一个维度，后端 SQL 是 `WHERE create_time >= ...`，
  把**所有房间**的礼物/弹幕按日期加总 —— 那是"全站总和的日曲线"。

  为什么那样没意义：各房间的基线差几十倍（单场平均钻石从 1.9 万到 99 万），
  加总后的起伏主要反映"今天一共开了几场"，而不是任何一个直播间变好或变差。

  现在改为：**同一房间自己和自己比** —— 每个数据点是一场直播。
  · 选一个房间：看它自己的走势（这次比上次好还是差）
  · 多选几个房间：叠在同一张图对比（这才是"多房间对比"的意义）
  · X 轴默认按**场次**：同一主播一天可能播两场（如下午场 + 晚间场，
    两者峰值能差 3 倍），按日聚合会把它们压成一个点、抹掉这个差异；也可切换按日/周/月
-->
<template>
  <!--
      空态时才把页面变成确定高度（.dy-trend-fill）：有数据时根节点保持原来的内容高，
      图表区一行都不动。空态下这里只有「页头 + 一张空卡」，卡不撑满就只剩上半屏。
    -->
  <div
    class="douyin-page dy-stagger p-4"
    :class="{ 'dy-trend-fill': !loading && !hasData && !queryError }"
  >
    <!-- 面包屑统一由顶栏渲染（原来这里那份与顶栏内容一字不差地重复） -->

    <!--
      页头：**先说清楚现在看的是谁**，再给筛选。
      之前标题只写「趋势分析」，正文里看不出这堆数字属于哪个直播间（多选时更糊），
      所以左上角直接放主播头像 + 名字，多选时把每个直播间列成一行。
    -->
    <div class="art-card p-4 mb-4 dy-trend-head">
      <!--
        移动端两行、桌面一行：
          · 身份（头像 + 名字 + 徽标）永远在最左
          · 桌面：两组分段控件在中间、操作在右
          · 手机：操作（选择直播间 / 粒度 / 刷新）跟身份同一行，分段控件单独一行
      -->
      <div class="flex flex-wrap items-center justify-between gap-2 lg:gap-3">
        <!-- flex-1 让身份这块可压缩：多选时名字变长也不会把右侧操作挤到下一行 -->
        <div class="flex min-w-0 flex-1 items-center gap-3">
          <el-avatar
            v-if="currentHosts.length === 1"
            :size="34"
            :src="currentHosts[0]?.avatar || undefined"
            class="shrink-0"
          >
            {{ currentHosts[0]?.name?.[0] }}
          </el-avatar>
          <el-avatar v-else :size="34" class="shrink-0 !bg-theme/10 !text-theme">
            {{ currentHosts.length }}
          </el-avatar>
          <div class="min-w-0">
            <div class="flex min-w-0 items-center gap-1.5">
              <h4 class="m-0 min-w-0 flex-1 truncate text-base font-semibold text-g-900">
                {{
                  currentHosts.length === 1
                    ? currentHosts[0]?.name
                    : '已选 ' + currentHosts.length + ' 个直播间'
                }}
              </h4>
              <!-- 手机上"近 30 天 · 按日 · 33 场"已由下方「数据统计范围」说明，这里只在 ≥sm 显示 -->
              <span
                class="hidden shrink-0 rounded bg-g-100 px-1.5 py-0.5 text-[10px] text-g-500 sm:inline-block"
              >
                {{ rangeLabel }} · {{ modeLabel }} · {{ totalSessions }} 场
              </span>
            </div>
            <p class="m-0 mt-0.5 hidden truncate text-[11px] text-g-500 sm:block">
              <template v-if="currentHosts.length > 1">
                {{ currentHosts.map((h) => h.name).join(' / ') }}
              </template>
              <template v-else> 与上一个等长周期对比 · 改价 / 补录后自动重建 </template>
            </p>
          </div>
        </div>

        <!-- 桌面：时间范围 + 粒度（中间一组） -->
        <div class="hidden items-center gap-2 sm:order-1 sm:flex">
          <div class="dy-seg shrink-0">
            <button
              v-for="r in RANGE_OPTIONS"
              :key="r.value"
              type="button"
              class="dy-seg__item"
              :class="{ 'is-active': range === r.value }"
              @click="
                () => {
                  range = r.value
                  refresh()
                }
              "
            >
              {{ r.label }}
            </button>
          </div>
          <div class="dy-seg shrink-0">
            <button
              v-for="m in MODE_OPTIONS"
              :key="m.value"
              type="button"
              class="dy-seg__item"
              :class="{ 'is-active': xMode === m.value }"
              @click="
                () => {
                  xMode = m.value
                  redraw()
                }
              "
            >
              {{ m.label }}
            </button>
          </div>
        </div>

        <!-- 操作：选择直播间 / 粒度（仅手机）/ 刷新 -->
        <div class="order-2 flex shrink-0 items-center gap-2">
          <el-popover
            placement="bottom-end"
            :width="280"
            trigger="click"
            popper-class="dy-host-pop"
          >
            <template #reference>
              <button type="button" class="dy-picker-btn">
                <ArtSvgIcon icon="ri:live-line" />
                <span class="hidden sm:inline">选择直播间</span>
                <span v-if="selectedHosts.length" class="dy-picker-btn__count">{{
                  selectedHosts.length
                }}</span>
                <ArtSvgIcon icon="ri:arrow-down-s-line" class="dy-picker-btn__caret" />
              </button>
            </template>
            <div class="dy-host-list max-h-[300px] overflow-y-auto">
              <div class="px-1 pb-1 text-[11px] text-g-400">最多选 4 个直播间对比</div>
              <label
                v-for="h in hosts"
                :key="h.hostId"
                class="dy-host-row"
                :class="{
                  'is-disabled': h.sessionCount === 0,
                  'is-checked': selectedHosts.includes(h.hostId)
                }"
                @click.prevent="toggleHost(h)"
              >
                <el-checkbox
                  :model-value="selectedHosts.includes(h.hostId)"
                  :disabled="
                    h.sessionCount === 0 ||
                    (!selectedHosts.includes(h.hostId) && selectedHosts.length >= 4)
                  "
                  @click.stop
                  @change="toggleHost(h)"
                />
                <el-avatar :size="20" :src="h.avatar || undefined" class="shrink-0">{{
                  h.name?.[0]
                }}</el-avatar>
                <span class="min-w-0 flex-1 truncate text-sm text-g-800">{{ h.name }}</span>
                <span class="shrink-0 text-[11px] text-g-400">{{ h.sessionCount }} 场</span>
              </label>
            </div>
          </el-popover>

          <!-- 手机：粒度收成一个下拉，省掉一整行（用 div 包住：el-dropdown 自身的 display 会盖掉 Tailwind 的 sm:hidden） -->
          <div class="sm:hidden">
            <el-dropdown
              trigger="click"
              @command="
                (v: string) => {
                  xMode = v as typeof xMode.value
                  redraw()
                }
              "
            >
              <button type="button" class="dy-picker-btn">
                <span>{{ modeLabel }}</span>
                <ArtSvgIcon icon="ri:arrow-down-s-line" class="dy-picker-btn__caret" />
              </button>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item v-for="m in MODE_OPTIONS" :key="m.value" :command="m.value">
                    {{ m.label }}
                  </el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </div>

          <el-button class="dy-refresh-btn" :loading="loading" @click="refresh">
            <ArtSvgIcon v-if="!loading" icon="ri:refresh-line" class="sm:mr-1" />
            <span class="hidden sm:inline">刷新</span>
          </el-button>
        </div>

        <!-- 手机：时间范围单独一行（可横滑） -->
        <div class="order-3 w-full overflow-x-auto sm:hidden">
          <div class="dy-seg w-max shrink-0">
            <button
              v-for="r in RANGE_OPTIONS"
              :key="r.value"
              type="button"
              class="dy-seg__item"
              :class="{ 'is-active': range === r.value }"
              @click="
                () => {
                  range = r.value
                  refresh()
                }
              "
            >
              {{ r.label }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <!--
      失败必须可见（P0-3）：不能把"取不到"显示成"没有数据"。
    -->
    <el-alert
      v-if="queryError"
      type="error"
      :closable="false"
      show-icon
      class="mb-5"
      title="趋势数据加载失败"
    >
      <div class="flex items-center gap-3 flex-wrap">
        <span class="text-xs break-all">{{ queryError }}</span>
        <el-button
          size="small"
          type="primary"
          plain
          class="!min-w-[88px]"
          :loading="loading"
          @click="refresh"
        >
          重试
        </el-button>
      </div>
    </el-alert>

    <!--
      首次加载先占住位置，再出内容（UI-AUDIT P0-3）。
      原来这里的占位块是 `v-loading`（白板 + 转圈）—— 现在换成**图表形状的骨架**：
      左侧纵轴刻度位、底部横轴、几根高低不同的柱子。数据回来时视觉上是"柱子长出来"，
      而不是"白板揭开"（与总览/信息查询页同一套做法）。
      高度按真实图表的 420px 占位，避免数据到达时高度一次性 +896px。
    -->
    <!--
      骨架必须复刻整页结构（KPI 6 卡 + 热力图 + 指标开关 + 指标图），原来只画了一张
      "柱状图卡片" —— 真实页是一屏五块，高度差一倍以上。标题用真实文本，
      数据到达时只有数字/图形替换，标题不闪。
    -->
    <div v-if="loading && !hasData">
      <!-- 统计范围行 -->
      <div class="mb-2 flex items-center gap-1.5 text-[11px] text-g-400">
        <el-skeleton-item variant="text" style="width: 200px; height: 11px" />
      </div>

      <!-- KPI 6 卡 -->
      <div class="dy-kpi-row mb-5 grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
        <div v-for="i in 6" :key="'kpi' + i" class="art-card p-4">
          <div class="text-[11px] leading-none">
            <el-skeleton-item
              variant="text"
              style="width: 60%; height: 11px; vertical-align: middle"
            />
          </div>
          <div class="mt-2 flex items-end gap-2">
            <el-skeleton-item variant="text" style="width: 56%; height: 20px" />
          </div>
          <div class="mt-2 text-[11px] leading-none">
            <el-skeleton-item
              variant="text"
              style="width: 40%; height: 11px; vertical-align: middle"
            />
          </div>
        </div>
      </div>

      <!-- 开播时段热力图 -->
      <div class="art-card p-5 mb-5">
        <div class="art-card-header">
          <div class="title">
            <h4>开播时段表现</h4>
            <p>正在统计各时段场均钻石…</p>
          </div>
        </div>
        <div class="dy-heat-wrap mt-2 flex gap-2 overflow-x-auto">
          <div class="flex shrink-0 flex-col gap-[3px] pt-[14px]">
            <div v-for="w in 7" :key="'w' + w" class="flex h-4 items-center">
              <el-skeleton-item variant="text" style="width: 14px; height: 10px" />
            </div>
          </div>
          <div class="dy-heat-inner min-w-0 flex-1">
            <div class="mb-1 h-3" />
            <div class="flex flex-col gap-[3px]">
              <div
                v-for="w in 7"
                :key="'row' + w"
                class="grid gap-[3px]"
                style="grid-template-columns: repeat(24, minmax(0, 1fr))"
              >
                <div
                  v-for="h in 24"
                  :key="'c' + w + '-' + h"
                  class="dy-heat-cell h-4 rounded-[3px] bg-g-100/60"
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 指标开关 -->
      <div class="art-card p-4 mb-5">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="shrink-0 text-sm text-g-600 mr-1">显示指标</span>
          <el-skeleton-item
            v-for="i in 4"
            :key="'tag' + i"
            variant="text"
            style="width: 72px; height: 24px; border-radius: 4px"
          />
        </div>
      </div>

      <!-- 指标图：默认 3 个指标，xl 两列 -->
      <div class="grid grid-cols-1 xl:grid-cols-2 gap-5 mb-5">
        <div v-for="i in 3" :key="'chart' + i" class="art-card p-5">
          <div class="mb-3 flex items-center gap-2 min-w-0">
            <el-skeleton-item variant="text" style="width: 92px; height: 14px" />
            <el-skeleton-item variant="text" style="width: 140px; height: 11px" />
          </div>
          <div class="h-56 rounded-lg bg-g-100/60" />
        </div>
      </div>
    </div>

    <!-- 没选房间：明确提示，而不是给一片空白 -->
    <!--
      空状态：没选直播间时给"直接点一个"的入口。
      原来是一个 el-empty 插图 + 一行字，用户反馈"空状态也要优化"。
    -->
    <div v-else-if="!selectedHosts.length" class="art-card dy-trends-empty p-10">
      <div class="mx-auto flex max-w-[560px] flex-col items-center justify-center text-center">
        <div
          class="mx-auto mb-3 flex size-12 items-center justify-center rounded-full bg-theme/10 text-theme"
        >
          <ArtSvgIcon icon="ri:line-chart-line" class="text-xl" />
        </div>
        <h4 class="m-0 text-base font-semibold text-g-900">先选一个直播间</h4>
        <p class="m-0 mt-1.5 text-xs leading-6 text-g-500">
          选定后会显示它的总量、开播时段表现和走势；多选可以叠加对比（最多 4 个）。
        </p>
        <div v-if="quickHosts.length" class="mt-4 flex flex-wrap justify-center gap-2">
          <button
            v-for="h in quickHosts"
            :key="h.hostId"
            type="button"
            class="dy-quick-host"
            @click="pickQuickHost(h)"
          >
            <el-avatar :size="18" :src="h.avatar || undefined" class="shrink-0">{{
              h.name?.[0]
            }}</el-avatar>
            <span class="max-w-[120px] truncate">{{ h.name }}</span>
            <span class="text-[11px] text-g-400">{{ h.sessionCount }} 场</span>
          </button>
        </div>
        <p v-else class="m-0 mt-4 text-xs text-g-400"
          >还没有采集到场次数据，先去「房间管理」添加直播间。</p
        >
      </div>
    </div>

    <template v-else-if="hasData">
      <!-- 全局 KPI 行（聚合所有已选房间）：钻石 / 送礼用户 / 弹幕 / 时长 / 钻时 / Top10 占比。
           每项带「环比上一个等长周期」，用后端已返回的 prevSummary，不额外请求；无比可数据时显式显示「环比 —」。 -->
      <!-- 明确写一句：下面这些数字统计的是谁 -->
      <!--
        统计范围（2026-11-11 第二次调整：长昵称/多直播间依然换行）

        试过"口径 + 可省略的名字"，但名字再长仍是正文，truncate 对内联元素无效、
        而且一行里塞两个信息本身就容易被挤断。现在只留**固定长度**的口径，
        主播名全部挪进 ⓘ 的 tooltip —— 结构上不可能再换行。
      -->
      <div class="mb-2 flex items-center gap-1.5 text-[11px] text-g-400">
        <el-tooltip placement="top" :show-after="200">
          <template #content>
            <div class="max-w-[320px] whitespace-normal leading-relaxed">
              统计范围：{{ scopeLabel }}<br />
              {{ rangeLabel }} · {{ modeLabel }} · 共 {{ totalSessions }} 场
            </div>
          </template>
          <ArtSvgIcon icon="ri:information-line" class="shrink-0 cursor-help" />
        </el-tooltip>
        <span class="shrink-0">{{ rangeLabel }} · {{ modeLabel }} · {{ totalSessions }} 场</span>
        <span class="min-w-0 truncate text-g-500">{{
          currentHosts.length > 1 ? `（${currentHosts.length} 个直播间）` : ''
        }}</span>
      </div>
      <div class="dy-kpi-row mb-5 grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
        <div v-for="k in kpiCards" :key="k.key" class="art-card p-4">
          <!--
            标签和环比在同一行、数值独占一行：数值长到 8 位数（13,427,740）时，
            原来「数值 + 环比」同行 flex-wrap 会把环比挤到下一行，卡片被撑高，
            整行卡片跟着变高（用户反馈的高度跳动）。环比挪到标签行右侧，
            数值行加 nowrap，结构上就不可能再换行。
          -->
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 truncate text-[11px] leading-none text-g-500">{{ k.label }}</div>
            <span
              v-if="k.delta !== null"
              class="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium leading-none"
              :class="k.delta >= 0 ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger'"
            >
              {{ k.delta >= 0 ? '↑' : '↓' }}{{ Math.abs(k.delta).toFixed(1) }}%
            </span>
            <span v-else class="shrink-0 text-[11px] leading-none text-g-400">环比 —</span>
          </div>
          <div
            class="mt-2 whitespace-nowrap text-xl font-semibold leading-none text-g-900 tabular-nums"
            >{{ k.value }}</div
          >
          <div class="mt-2 min-h-[11px] text-[11px] leading-none text-g-400">{{
            k.hint || ''
          }}</div>
        </div>
      </div>

      <!--
        ③ 开播时段表现：24 小时 × 周几 的「场均钻石」热力图
        用"场均"而不是"总量"：黄金时段播一场顶三场，看总量只会奖励播得多的人。
      -->
      <div class="art-card p-5 mb-5">
        <div class="art-card-header">
          <div class="title">
            <h4>开播时段表现</h4>
            <p>
              <b class="text-g-700">{{ scopeLabel }}</b> · 横轴 0–23
              点、纵轴周几，颜色是该时段的场均钻石<template v-if="bestSlot">
                · 最佳 {{ bestSlot.weekday }} {{ bestSlot.hour }} 点，场均
                {{ fmtNum(bestSlot.avg) }} 钻（{{ bestSlot.count }} 场）</template
              >
            </p>
          </div>
        </div>
        <!--
          用 CSS 网格画热力图，不用 echarts：
          heatmap 在"类目轴 + 坐标名"这套组合上试了三轮都画不出格子（下标/类目名都对不上），
          而这里只有 168 个格子，div + 背景色最稳，还自带响应式。
        -->
        <div class="dy-heat-wrap mt-2 flex gap-2 overflow-x-auto">
          <!-- 周几标签 -->
          <div class="flex shrink-0 flex-col gap-[3px] pt-[14px]">
            <div
              v-for="w in WEEK_LABELS"
              :key="w"
              class="flex h-4 items-center text-[10px] text-g-400"
            >
              {{ w }}
            </div>
          </div>
          <div class="dy-heat-inner min-w-0 flex-1">
            <!-- 小时刻度 -->
            <div
              class="mb-1 grid gap-[3px]"
              style="grid-template-columns: repeat(24, minmax(0, 1fr))"
            >
              <div
                v-for="h in 24"
                :key="'h' + h"
                class="text-center text-[9px] leading-none text-g-400"
              >
                {{ (h - 1) % 3 === 0 ? h - 1 : '' }}
              </div>
            </div>
            <div class="flex flex-col gap-[3px]">
              <div
                v-for="w in WEEK_LABELS"
                :key="w"
                class="grid gap-[3px]"
                style="grid-template-columns: repeat(24, minmax(0, 1fr))"
              >
                <div
                  v-for="c in heatCellsFor(w)"
                  :key="w + c.hour"
                  class="dy-heat-cell h-4 rounded-[3px]"
                  :style="{ background: c.bg, animationDelay: c.hour * 12 + 'ms' }"
                  :title="c.title"
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 指标开关：自己选要看哪些 -->
      <div class="art-card p-4 mb-5">
        <!-- 手机上指标多，横向滚动而不是换成三行（换行会把卡片撑高） -->
        <div class="flex items-center gap-2 overflow-x-auto md:flex-wrap">
          <span class="shrink-0 text-sm text-g-600 mr-1">显示指标</span>
          <el-check-tag
            v-for="m in allMetrics"
            :key="m.key"
            class="shrink-0"
            :checked="activeMetrics.includes(m.key)"
            @change="(v: boolean) => toggleMetric(m.key, v)"
          >
            {{ m.label }}
          </el-check-tag>
        </div>
      </div>

      <!--
        每个指标一张图。
        不做多指标叠一张：量级差太大（钻石 6 位数 vs 峰值 3 位数），
        共用一根轴会把小的那条压成贴地直线 —— 这是原来「时间线」犯过的错。

        这里用「全部渲染 + v-show 切换」而不是 v-for + 动态 :ref：
        函数式 :ref 每次渲染都会生成新闭包，会触发
        "Maximum recursive updates exceeded"（实测踩到过）。
        固定 ref 引用 + v-show 没有这个问题，图表实例也不用来回销毁重建。

        :data-metric 不是摆设：allMetrics 是 script setup 的 const，
        编译器把该 v-for 标成 STABLE_FRAGMENT，纯静态子节点不会进
        dynamicChildren，patch 时被整体跳过 —— v-show 的 updated 钩子
        永远不执行，勾选非默认指标后卡片一直是 display:none（实测踩到过）。
        给元素一个动态 prop（pf>0）才会被收集进 dynamicChildren、走正常 patch。
      -->
      <!-- 指标图：宽屏两列并排（原来一列竖排 4 张、每张 288px，一屏放不下又不精致） -->
      <div class="grid grid-cols-1 xl:grid-cols-2 gap-5 mb-5">
        <div
          v-for="m in allMetrics"
          v-show="activeMetrics.includes(m.key)"
          :key="m.key"
          :data-metric="m.key"
          class="art-card p-5"
        >
          <!-- 卡片标题改成一行：图标 + 标题 +（灰字）说明，X 轴提示靠右 -->
          <div class="mb-3 flex items-center gap-2 min-w-0">
            <ArtSvgIcon :icon="m.icon" class="text-theme shrink-0" />
            <h4 class="m-0 shrink-0 text-sm font-medium text-g-900">{{ m.label }}</h4>
            <span class="truncate text-[11px] text-g-400">{{ m.hint }}</span>
            <span class="ml-auto hidden shrink-0 text-[11px] text-g-400 md:inline">{{
              xAxisLabel
            }}</span>
          </div>
          <!-- ref 用静态 key，配合下面的 chartRefs 记录 -->
          <div :ref="recordChart(m.key)" class="h-56"></div>
        </div>
      </div>
    </template>

    <div v-else-if="!queryError" class="art-card dy-trend-empty p-10">
      <el-empty description="该时间范围内没有数据" :image-size="80">
        <div class="text-xs text-g-500">
          可以换一个更长的时间范围，或先确认这些房间是否已开始采集。
        </div>
      </el-empty>
    </div>
  </div>
</template>

<script setup lang="ts">
  import { computed, nextTick, onActivated, onMounted, onUnmounted, ref, watch } from 'vue'
  import { storeToRefs } from 'pinia'
  import { useChartOps } from '@/hooks/core/useChart'
  import { useSettingStore } from '@/store/modules/setting'
  import { ElMessage } from 'element-plus'
  import { echarts } from '@/plugins/echarts'
  import {
    fetchHostTrends,
    fetchStreamers,
    type HostTrendSeries,
    type TrendMetricKey
  } from '@/api/douyin'
  import { apiErrorMessage } from '@/utils/douyin-error'
  import { fmtNum, fmtTime } from '@/utils/format'

  defineOptions({ name: 'DouyinTrends' })

  // 场次明细表已删（用户要求），跳详情用的 router 也一并移除

  const loading = ref(true)
  const queryError = ref('')
  const hosts = ref<
    { hostId: number; name: string; avatar: string | null; sessionCount: number }[]
  >([])
  const selectedHosts = ref<number[]>([])
  const series = ref<HostTrendSeries[]>([])
  const range = ref('30d')
  /** X 轴粒度：场次（默认）/ 日 / 周 / 月 */
  const xMode = ref<'session' | 'day' | 'week' | 'month'>('day')

  const hasData = computed(() => series.value.some((s) => s.points.length > 0))

  /** KPI 卡上展示的四项（平均每场） */

  /** 全部可选指标 */
  const allMetrics: { key: TrendMetricKey; label: string; icon: string; hint: string }[] = [
    {
      key: 'peakOnline',
      label: '峰值在线',
      icon: 'ri:signal-wifi-line',
      hint: '每场最高同时在线人数'
    },
    {
      key: 'diamonds',
      label: '钻石',
      icon: 'ri:diamond-line',
      hint: '礼物收入（按日/周/月时取合计）'
    },
    { key: 'danmaku', label: '弹幕', icon: 'ri:chat-3-line', hint: '每场弹幕条数' },
    { key: 'gifts', label: '礼物数', icon: 'ri:gift-2-line', hint: '每场礼物件数' },
    { key: 'users', label: '参与用户', icon: 'ri:group-line', hint: '每场发过弹幕或送礼的人数' },
    { key: 'durationMinutes', label: '时长', icon: 'ri:time-line', hint: '每场直播分钟数' },
    {
      key: 'diamondsPerHour',
      label: '钻/时',
      icon: 'ri:speed-up-line',
      hint: '每小时钻石，排除"播得久所以赚得多"'
    },
    {
      key: 'danmakuPerThousand',
      label: '弹幕/千人',
      icon: 'ri:chat-smile-2-line',
      hint: '每千名在线观众的弹幕量，衡量互动热度'
    }
  ]

  /** 默认只看这三个：监测场景最关心的就是"人多不多、赚不赚、聊不聊" */
  const activeMetrics = ref<TrendMetricKey[]>(['peakOnline', 'diamonds', 'danmaku'])

  /**
   * 切换指标显示。
   *
   * 注意：`el-check-tag` 的 change 事件传出的是**新值**（它内部已经做了 `!checked`），
   * 所以这里必须用传进来的 
ext`，不能再按当前状态取反一次 ——
   * 两个反相会互相抵消，表现就是"点了没反应"（实测踩到过）。
   */
  function toggleMetric(key: TrendMetricKey, next: boolean) {
    const i = activeMetrics.value.indexOf(key)
    if (next) {
      if (i < 0) activeMetrics.value.push(key)
    } else {
      // 至少留一个，否则页面会空掉。必须说出来，否则用户看到的是"点了没反应"（UI-AUDIT P2-12）
      if (activeMetrics.value.length === 1) {
        ElMessage.info('至少保留一个指标')
        return
      }
      if (i >= 0) activeMetrics.value.splice(i, 1)
    }
  }

  /**
   * 指标 → 图表容器 DOM 的映射。
   *
   * 故意用普通对象（不是 ref）：它只在渲染后被写入、在 redraw 里被读取，
   * 不参与响应式。放进响应式里会在写它的同时触发重渲染，正是
   * "Maximum recursive updates exceeded" 的成因之一。
   */
  const chartEls: Record<string, HTMLElement> = {}
  function recordChart(key: string) {
    return (el: unknown) => {
      if (el instanceof HTMLElement) chartEls[key] = el
    }
  }

  /** 与上一周期比：只在有 prevSummary 时给 */

  /**
   * 按 X 轴粒度把「每场」的点聚合。
   * 按场次时原样返回；按日/周/月时，**默认取平均**（求平均才是"每场表现"，
   * 求和会让"播得多的那天"凭空显得更好）。
   *
   * 例外见 SUM_METRICS：钻石必须**求和**。一天播 3 场、每场 10 万，那天就是 30 万；
   * 取平均会把它压成 10 万，看不出这一天到底收了多少钱（用户反馈：
   * "钻石图表应该是总数不是平均数"）。
   */
  function bucketKey(startAt: string): string {
    const d = new Date(String(startAt).replace(' ', 'T'))
    if (Number.isNaN(d.getTime())) return String(startAt).slice(0, 10)
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    if (xMode.value === 'day') return `${y}-${m}-${day}`
    if (xMode.value === 'month') return `${y}-${m}`
    // 周：以周一为界
    const wd = d.getDay()
    const diff = wd === 0 ? 6 : wd - 1
    const mon = new Date(d)
    mon.setDate(d.getDate() - diff)
    return `${mon.getFullYear()}-${String(mon.getMonth() + 1).padStart(2, '0')}-${String(mon.getDate()).padStart(2, '0')}`
  }

  const xAxisLabel = computed(() => {
    const map: Record<string, string> = {
      session: 'X 轴：每场直播',
      day: 'X 轴：按日（钻石取当天合计，其余取每场平均）',
      week: 'X 轴：按周（钻石取当周合计，其余取每场平均）',
      month: 'X 轴：按月（钻石取当月合计，其余取每场平均）'
    }
    return map[xMode.value]
  })

  interface Bucket {
    label: string
    keys: TrendMetricKey[]
    /** 每个指标的累加值 + 场次数，最后取平均 */
    acc: Record<string, number>
    count: number
    sessions: number[]
  }

  /**
   * 按日/周/月聚合时，这几个指标取**合计**（其余仍取每场平均）。
   *
   * 为什么要分开：钻石是"钱"的口径，一天的合计才有意义（用户原话：
   * "钻石图表应该是总数不是平均数"）。而"峰值在线 / 钻时 / 弹幕每千人"这类
   * 本来就是"每场"或"每小时"的强度指标，求和没有物理含义，取平均才对。
   */
  const SUM_METRICS: TrendMetricKey[] = ['diamonds']

  /** 把一个序列转成 X 轴标签 + 各指标的数值数组 */
  function toAxis(s: HostTrendSeries, metricKeys: TrendMetricKey[]) {
    if (xMode.value === 'session') {
      return {
        labels: s.points.map((p) => fmtTime(p.startAt)),
        values: metricKeys.map((k) => s.points.map((p) => (p[k] as number) ?? 0)),
        points: s.points
      }
    }
    const order: string[] = []
    const map = new Map<string, Bucket>()
    for (const p of s.points) {
      const k = bucketKey(p.startAt)
      if (!map.has(k)) {
        map.set(k, { label: k, keys: metricKeys, acc: {}, count: 0, sessions: [] })
        order.push(k)
      }
      const b = map.get(k)!
      for (const mk of metricKeys) b.acc[mk] = (b.acc[mk] || 0) + ((p[mk] as number) ?? 0)
      b.count += 1
      b.sessions.push(p.sessionId)
    }
    const buckets = order.map((k) => map.get(k)!).sort((a, b) => a.label.localeCompare(b.label))
    return {
      labels: buckets.map((b) => b.label),
      values: metricKeys.map((mk) =>
        buckets.map((b) => {
          const acc = b.acc[mk] || 0
          // 钻石取合计；其余取每场平均（见 SUM_METRICS 的说明）
          return SUM_METRICS.includes(mk) ? Math.round(acc) : Math.round(acc / b.count)
        })
      ),
      points: buckets.flatMap((b) => b.sessions)
    }
  }

  /** 等一帧，让 v-show 的 display 变更真正生效（浏览器需要一次样式计算） */
  function nextFrame() {
    return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  }

  /**
   * 等某个图表的容器变成可见且有尺寸。
   *
   * 为什么不能只用 `await nextTick()`：在 `flush: 'post'` 的 watcher 里，
   * nextTick 会**立即** resolve，而此时 v-show 改的 display 还没被浏览器计算，
   * clientWidth 依旧是 0（实测刚勾选的容器是 `0x0`）——
   * 于是被"尺寸为 0 就跳过"的守卫拦掉，图永远画不出来。
   * 这里显式轮询到可见为止，最多等 ~500ms。
   */
  async function waitVisible(el: HTMLElement, tries = 25): Promise<boolean> {
    for (let i = 0; i < tries; i++) {
      if (el.clientWidth > 0 && el.clientHeight > 0) return true
      await nextFrame()
    }
    return el.clientWidth > 0 && el.clientHeight > 0
  }

  /** 用柱状图呈现的"量类"指标；人数/比率/时长仍用折线 */
  const BAR_METRICS = ['diamonds', 'danmaku', 'gifts']

  /** 模板的图表主题（调色板/字号），与 Art Design Pro 的图表组件保持一致 */
  const chartOps = computed(() => useChartOps())
  const { isDark } = storeToRefs(useSettingStore())

  /** 渲染/重绘所有指标图 */
  async function redraw() {
    await nextTick()
    for (const m of allMetrics) {
      if (!activeMetrics.value.includes(m.key)) continue
      const el = chartEls[m.key]
      if (!el) continue
      // 等容器真正显示出来（见 waitVisible 的说明）
      if (!(await waitVisible(el))) continue
      const existing = echarts.getInstanceByDom(el)
      if (existing) existing.dispose()
      if (!series.value.length) continue
      const chart = echarts.init(el)

      // 用第一个序列的 X 轴（按场次时各房间场次不同，无法对齐 —— 这是"按场次"的固有限制，
      // 所以多房间对比时提示用日期粒度）
      const aligned = xMode.value !== 'session'
      const first = toAxis(series.value[0], [m.key])
      const labels = first.labels

      /*
       * 样式全部对齐模板的图表组件（hooks/core/useChart.ts 的 getSplitLineStyle 等）：
       *   · 网格线用**虚线**（#EDEDED / 暗色 #444），坐标轴线与刻度隐藏
       *   · 调色板用 useChartOps().colors（主色 + #4ABEFF + #14DEBA + #FFAF20 …）
       *   · 折线去掉圆点、线宽 2.5；柱状圆角 6、最大宽度 18
       * 之前这里是 echarts 默认样式（实线网格 + 默认蓝），所以看着"不如模板精致"。
       */
      const theme = chartOps.value
      const axisColor = isDark.value ? '#444' : '#EDEDED'
      const labelColor = '#999'
      const splitLine = { show: true, lineStyle: { color: axisColor, width: 1, type: 'dashed' } }
      const axisLine = { show: false, lineStyle: { color: axisColor } }

      const option: Record<string, unknown> = {
        color: theme.colors,
        textStyle: { fontSize: 12, color: labelColor },
        tooltip: {
          trigger: 'axis',
          valueFormatter: (v: number) => fmtNum(v),
          backgroundColor: isDark.value ? 'rgba(30,30,32,0.95)' : 'rgba(255,255,255,0.98)',
          borderWidth: 1,
          borderColor: axisColor,
          borderRadius: 8,
          padding: [8, 12],
          textStyle: { fontSize: 12, color: isDark.value ? '#eee' : '#333' }
        },
        legend: {
          data: series.value.map((s) => s.name),
          type: 'scroll',
          bottom: 0,
          left: 'center',
          icon: 'circle',
          itemWidth: 8,
          itemHeight: 8,
          itemGap: 16,
          textStyle: { fontSize: 12, color: labelColor }
        },
        grid: { left: 8, right: 16, top: 16, bottom: 36, containLabel: true },
        xAxis: {
          type: 'category',
          data: labels,
          axisLine,
          axisTick: { show: false },
          axisLabel: {
            fontSize: 11,
            color: labelColor,
            rotate: 0,
            // 日期只留 MM-DD；标签多时自动抽稀，避免挤成一团
            formatter: (v: string) => (typeof v === 'string' && v.length >= 10 ? v.slice(5) : v),
            interval: labels.length > 14 ? Math.ceil(labels.length / 12) - 1 : 0,
            hideOverlap: true
          }
        },
        yAxis: {
          type: 'value',
          axisLine,
          axisTick: { show: false },
          splitLine,
          axisLabel: { fontSize: 11, color: labelColor, formatter: (v: number) => fmtNum(v) }
        },
        series: series.value.map((s, i) => {
          const ax = toAxis(s, [m.key])
          const isBar = BAR_METRICS.includes(m.key)
          return {
            name: s.name,
            // 量类指标用柱（一眼看量级），比率/人数类用折线
            type: isBar ? 'bar' : 'line',
            smooth: true,
            showSymbol: false,
            symbolSize: 0,
            connectNulls: true,
            ...(isBar
              ? {
                  barMaxWidth: 18,
                  itemStyle: { borderRadius: [6, 6, 0, 0], opacity: 0.9 },
                  emphasis: { focus: 'series' }
                }
              : {
                  lineStyle: { width: 2.5 },
                  areaStyle:
                    series.value.length === 1
                      ? {
                          opacity: 0.16,
                          color: {
                            type: 'linear',
                            x: 0,
                            y: 0,
                            x2: 0,
                            y2: 1,
                            colorStops: [
                              { offset: 0, color: theme.colors[i % theme.colors.length] },
                              { offset: 1, color: 'rgba(255,255,255,0)' }
                            ]
                          }
                        }
                      : undefined
                }),
            data: ax.values[0]
          }
        })
      }
      chart.setOption(option)
      // 多房间时 X 轴按场次无法对齐，给出说明而不是画错
      if (!aligned && series.value.length > 1) {
        chart.setOption({
          graphic: [
            {
              type: 'text',
              right: 12,
              top: 8,
              style: {
                text: '多房间对比建议切到"按日"，各房间场次数不同无法按场次对齐',
                fontSize: 11,
                fill: '#8a94a6'
              }
            }
          ]
        })
      }
    }
  }

  function disposeCharts() {
    // chartEls 是普通对象（Record），不是数组 —— 原来写 .forEach 会在卸载时抛
    // TypeError: chartEls.forEach is not a function，echarts 实例全部泄漏。
    Object.values(chartEls).forEach((el) => echarts.getInstanceByDom(el)?.dispose())
  }

  async function loadHosts() {
    try {
      /**
       * 用 /api/streamers：它返回 `{ id, name, avatar, session_count, sec_uid }`，
       * 其中 `id` 就是趋势接口要的 streamer 主键，`session_count` 可直接用来排序。
       *
       * 注意别用 /api/streamers 里的 `sec_uid` 当 id —— 那是真的抖音 sec_uid（字符串），
       * 不是主键。另外 /api/rooms 只包含"已监控"的房间，会漏掉部分主播，
       * 所以这里用 streamers 全量。
       */
      const list = await fetchStreamers()
      hosts.value = list
        .map((h) => ({
          hostId: Number(h.id),
          name: h.name,
          // 后端返回的是 avatar（不是 avatar_url）—— 读错字段会让这排头像永远空白（审计 P1-15）
          avatar: h.avatar ?? h.avatar_url ?? null,
          sessionCount: h.session_count ?? 0
        }))
        .filter((h) => Number.isFinite(h.hostId))
      // 默认选场次最多的那个房间，省一步操作
      if (!selectedHosts.value.length) {
        const best = [...hosts.value].sort((a, b) => b.sessionCount - a.sessionCount)[0]
        if (best && best.sessionCount > 0) selectedHosts.value = [best.hostId]
      }
    } catch (e) {
      queryError.value = apiErrorMessage(e, '房间列表加载失败')
    }
  }

  /** 数据加载时间（供 onActivated 节流判断用） */
  let lastLoadedAt = 0

  async function refresh() {
    if (!selectedHosts.value.length) {
      series.value = []
      loading.value = false
      return
    }
    loading.value = true
    try {
      const data = await fetchHostTrends(selectedHosts.value, range.value)
      series.value = data.series || []
      queryError.value = ''
      lastLoadedAt = Date.now()
      await redraw()
    } catch (e) {
      queryError.value = apiErrorMessage(e, '趋势数据加载失败')
    } finally {
      loading.value = false
    }
  }

  /* ===== ③ 开播时段表现：24×7 热力图 ===== */

  /** 当前选中的直播间（头部展示用） */
  const currentHosts = computed(() =>
    series.value.length
      ? series.value
      : hosts.value.filter((h) => selectedHosts.value.includes(h.hostId))
  )
  const rangeLabel = computed(() => RANGE_OPTIONS.find((r) => r.value === range.value)?.label || '')
  const modeLabel = computed(() => MODE_OPTIONS.find((m) => m.value === xMode.value)?.label || '')
  /** 当前统计范围（直播间名字），给各区块标注"这批数据是谁的" */
  const scopeLabel = computed(() =>
    currentHosts.value.length ? currentHosts.value.map((h) => h.name).join(' / ') : '未选择直播间'
  )

  const totalSessions = computed(() =>
    series.value.reduce((a, s) => a + (s.summary.sessions || 0), 0)
  )

  /** 选择/取消一个直播间（最多 4 个） */
  function toggleHost(h: { hostId: number; sessionCount: number }) {
    if (h.sessionCount === 0) return
    const i = selectedHosts.value.indexOf(h.hostId)
    if (i >= 0) selectedHosts.value.splice(i, 1)
    else if (selectedHosts.value.length < 4) selectedHosts.value.push(h.hostId)
    else return
    refresh()
  }

  /** 空状态里"直接点一个"用：只显示有场次的，按场次排序取前 8 个 */
  const quickHosts = computed(() =>
    hosts.value
      .filter((h) => h.sessionCount > 0)
      .sort((a, b) => b.sessionCount - a.sessionCount)
      .slice(0, 8)
  )

  function pickQuickHost(h: { hostId: number }) {
    selectedHosts.value = [h.hostId]
    refresh()
  }

  const RANGE_OPTIONS = [
    { value: '7d', label: '近 7 天' },
    { value: '30d', label: '近 30 天' },
    { value: '90d', label: '近 90 天' },
    { value: 'all', label: '全部' }
  ]

  // as const：value 收窄成字面量联合，模板里 xMode = m.value 才不会报 TS2322
  const MODE_OPTIONS = [
    { value: 'session', label: '按场次' },
    { value: 'day', label: '按日' },
    { value: 'week', label: '按周' },
    { value: 'month', label: '按月' }
  ] as const
  const WEEK_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

  /** 每格累计：钻石之和 / 场次数（点里没有直播时长的，用场次做分母就是"场均"） */
  const heatBuckets = computed(() => {
    const grid = Array.from({ length: 7 }, () =>
      Array.from({ length: 24 }, () => ({ sum: 0, n: 0 }))
    )
    for (const s of series.value) {
      for (const p of s.points) {
        if (!p.hasData || !p.startAt) continue
        const d = new Date(String(p.startAt).replace(' ', 'T'))
        if (Number.isNaN(d.getTime())) continue
        const wd = (d.getDay() + 6) % 7 // 0=周一
        const hh = d.getHours()
        grid[wd][hh].sum += Number(p.diamonds) || 0
        grid[wd][hh].n += 1
      }
    }
    return grid
  })

  /** 最佳时段（场均钻石最高，且至少 1 场） */
  const bestSlot = computed(() => {
    let best: { weekday: string; hour: number; avg: number; count: number } | null = null
    const grid = heatBuckets.value
    for (let wd = 0; wd < 7; wd++) {
      for (let hh = 0; hh < 24; hh++) {
        const b = grid[wd][hh]
        if (!b.n) continue
        const avg = b.sum / b.n
        if (!best || avg > best.avg) {
          best = { weekday: WEEK_LABELS[wd], hour: hh, avg: Math.round(avg), count: b.n }
        }
      }
    }
    return best
  })

  /**
   * 热力图的格子数据（168 格）。
   * ratio 用**中位数**做分母：一场 205 万的爆发场会把 max 顶到 200 万，
   * 其余几万的格子就全变成最浅色，看起来像"没有数据"。
   */
  const heatScale = computed(() => {
    const grid = heatBuckets.value
    const avgs: number[] = []
    for (let wd = 0; wd < 7; wd++) {
      for (let hh = 0; hh < 24; hh++) {
        const b = grid[wd][hh]
        if (b.n) avgs.push(b.sum / b.n)
      }
    }
    avgs.sort((a, b) => a - b)
    const mid = avgs.length ? avgs[Math.floor((avgs.length - 1) * 0.5)] : 0
    return Math.max(1, mid)
  })

  /** 按周几取一行 24 个格子 */
  function heatCellsFor(weekday: string) {
    const wd = WEEK_LABELS.indexOf(weekday)
    const grid = heatBuckets.value
    const scale = heatScale.value
    return Array.from({ length: 24 }, (_, hh) => {
      const b = grid[wd]?.[hh] || { sum: 0, n: 0 }
      const avg = b.n ? b.sum / b.n : 0
      const ratio = b.n ? Math.min(1, avg / scale) : 0
      return {
        hour: hh,
        avg,
        bg: b.n ? `rgba(99, 102, 241, ${(0.12 + ratio * 0.78).toFixed(3)})` : 'transparent',
        title: b.n
          ? `${weekday} ${hh}:00 · 场均 ${fmtNum(Math.round(avg))} 钻（${b.n} 场）`
          : `${weekday} ${hh}:00 · 没有场次`
      }
    })
  }

  /** 全局 KPI（聚合所有已选房间）+ 环比（后端 prevSummary） */
  const kpiCards = computed(() => {
    const ss = series.value
    if (!ss.length) return []
    const nf = (n: number) => new Intl.NumberFormat('zh-CN').format(Math.round(n))
    const pts = ss.flatMap((s) => s.points.filter((p) => p.hasData))
    const sum = (k: 'diamonds' | 'users' | 'danmaku' | 'durationMinutes') =>
      pts.reduce((a, p) => a + (Number(p[k]) || 0), 0)
    const diamonds = sum('diamonds'),
      users = sum('users'),
      danmaku = sum('danmaku'),
      minutes = sum('durationMinutes')
    const hours = minutes / 60
    const days = new Set(pts.map((p) => (p.startAt || '').slice(0, 10)).filter(Boolean)).size
    const prevs = ss.map((s) => s.prevSummary).filter((x): x is NonNullable<typeof x> => !!x)
    const prevAvg = (k: 'avgDiamonds' | 'avgDanmaku' | 'avgDurationMinutes') =>
      prevs.length ? prevs.reduce((a, p) => a + (Number(p[k]) || 0), 0) / prevs.length : null
    const prevSessions = prevs.reduce((a, p) => a + (p.sessions || 0), 0)
    const prevTotal = (k: 'avgDiamonds' | 'avgDanmaku' | 'avgDurationMinutes') => {
      const a = prevAvg(k)
      return a != null && prevSessions ? a * prevSessions : null
    }
    const pct = (cur: number, prev: number | null) =>
      prev && prev > 0 ? ((cur - prev) / prev) * 100 : null
    const withTop10 = ss.filter((s) => typeof s.summary.top10Share === 'number')
    const top10 = withTop10.length
      ? withTop10.reduce((a, s) => a + (s.summary.top10Share || 0), 0) / withTop10.length
      : null
    const per = (v: number, n: number) => (n > 0 ? nf(v / n) : '—')
    return [
      {
        key: 'diamonds',
        label: '总钻石',
        value: nf(diamonds),
        delta: pct(diamonds, prevTotal('avgDiamonds')),
        hint: '场均 ' + per(diamonds, pts.length)
      },
      {
        key: 'users',
        label: '送礼用户（人次）',
        value: nf(users),
        delta: null,
        hint: '场均 ' + per(users, pts.length)
      },
      {
        key: 'danmaku',
        label: '弹幕数',
        value: nf(danmaku),
        delta: pct(danmaku, prevTotal('avgDanmaku')),
        hint: '场均 ' + per(danmaku, pts.length)
      },
      {
        key: 'duration',
        label: '总时长',
        value: Math.round(hours) + ' 小时',
        delta: pct(minutes, prevTotal('avgDurationMinutes')),
        hint: '开播 ' + days + ' 天 · 场均 ' + per(minutes, pts.length) + ' 分钟'
      },
      {
        key: 'dph',
        label: '钻 / 时',
        value: hours > 0 ? nf(diamonds / hours) : '—',
        delta: null,
        hint: '按总时长折算'
      },
      {
        key: 'top10',
        label: 'Top10 占比',
        value: top10 == null ? '—' : top10.toFixed(1) + '%',
        delta: null,
        hint: '前 10 名用户贡献的钻石占比'
      }
    ]
  })

  // 指标开关变化时只重绘，不用重新请求。
  // flush: 'post' → 回调在 DOM 更新**之后**执行，这样刚勾上的图表容器已经显示、
  // 拿得到真实尺寸（默认 'pre' 会在 DOM 更新前跑，容器还是 display:none）。
  watch(activeMetrics, () => redraw(), { deep: true, flush: 'post' })

  /**
   * 图表跟随视口变化（UI-AUDIT P0-4）。
   *
   * 原来没有任何 resize 监听：窗口缩小后 canvas 仍按旧宽度绘制，超出部分被容器裁掉
   * （实测 1024 视口下 canvas 仍是 1443px）。这页又是 keep-alive，切回来也不会重建，
   * 所以窗口改过大小后必须主动 resize。
   */
  let resizeTimer: number | undefined
  function handleResize() {
    if (resizeTimer) window.clearTimeout(resizeTimer)
    resizeTimer = window.setTimeout(() => {
      for (const m of allMetrics) {
        const el = chartEls[m.key]
        if (el) echarts.getInstanceByDom(el)?.resize()
      }
    }, 150)
  }

  onMounted(async () => {
    window.addEventListener('resize', handleResize)
    await loadHosts()
    await refresh()
  })

  // keep-alive：切回来时容器宽度可能已经变了（侧边栏折叠、窗口缩放），补一次 resize；
  // 同时**补一次取数** —— 这页没有轮询，原来切走期间结束的场次回来也看不到（审计 P2-14）。
  // 用 30 秒节流，避免在标签页之间来回点时反复打接口。
  onActivated(async () => {
    nextTick(() => handleResize())
    if (Date.now() - lastLoadedAt < 30000) return
    await loadHosts()
    await refresh()
  })

  onUnmounted(() => {
    window.removeEventListener('resize', handleResize)
    if (resizeTimer) window.clearTimeout(resizeTimer)
    disposeCharts()
  })
</script>

<style scoped>
  /*
   * 空态撑满：页面此时只有「页头 + 空态卡」，卡按内容高 200 多 px，下方留 700 多 px 空白。
   * 只在桌面加 min-height —— 手机上内容本来就撑满，硬给全高反而多出一截空白。
   * 用 min-height 而不是 height：内容万一更高，也不会被裁掉。
   */
  @media (min-width: 641px) {
    /*
     * 选择器写三个类：douyin-motion.scss 的 `@media(min-width:769px) .douyin-page.p-4`
     * 给桌面端留了 20px 底边距，和这里是同权重（0,2,0），谁后注入谁赢 —— 不能赌顺序。
     * 三个类（0,3,0）稳定压过它，只影响空态这一种情况。
     */
    .douyin-page.dy-stagger.dy-trend-fill {
      display: flex;
      flex-direction: column;
      min-height: var(--art-full-height, calc(100dvh - 60px));
      /* 那 20px 底边距是给「内容滚到底」留的呼吸位，空态卡自己已经撑到底了，
         留着就变成底部一条 40px 的空白（=20 自身 padding + 15 useLayoutHeight 的 extraSpacing）。
         清掉后和「信息查询」空态一致：只剩 extraSpacing 那 15px。 */
      padding-bottom: 0;
    }

    .dy-trend-fill > .dy-trend-head {
      flex: 0 0 auto;
    }

    /*
     * 两张空态卡：
     *   .dy-trend-empty  「该时间范围内没有数据」（本页注释里那种）
     *   .dy-trends-empty 「先选一个直播间」引导态 —— 它在 douyin-mobile.scss:1419
     *                     写过 min-height: calc(100vh - 260px)，260 是拍出来的魔数，
     *                     实际 chrome 比它高，卡就矮一截、下面留一条空白（用户截图）。
     * 这里用两个类（0,2,0）压过那个单类规则（0,1,0），把它改成 flex:1 撑满。
     * 库里 .art-card 也是单类权重、且在本 scoped 块之后注入，所以必须写满两个类。
     */
    .art-card.dy-trend-empty,
    .art-card.dy-trends-empty {
      flex: 1 1 auto;
      min-height: 320px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      margin-bottom: 0;
    }
  }

  /*
   * 移动端：页头压缩成两行
   *   row1  头像 + 主播名 + 徽标   ……   [选择直播间(仅图标)] [刷新(仅图标)]
   *   row2  时间范围 + 粒度（一行，放不下就横滑）
   * 之前是 4 行（身份 / 副标题 / 选择器 / 两组筛选），手机上占掉小半屏。
   */
  @media (max-width: 640px) {
    .dy-trend-head {
      padding: 12px 14px;
    }

    .dy-trend-head .dy-seg {
      height: 30px;
      padding: 2px;
    }

    .dy-trend-head .dy-seg__item {
      height: 26px;
      padding: 0 8px;
      font-size: 11px;
    }

    .dy-trend-head .dy-picker-btn {
      height: 30px;
      padding: 0 8px;
    }

    /* 刷新按钮在手机上只留图标（文字已隐藏）：收成 40px 方块，样式对齐旁边的 dy-picker-btn */
    .dy-trend-head .dy-refresh-btn {
      width: 40px !important;
      min-width: 40px !important;
      padding: 0 !important;
      height: 30px !important;
      min-height: 30px !important;
      border: 0;
      background: var(--art-gray-100, #f4f5f7);
      color: var(--art-gray-600, #5b6068);
    }

    .dy-trend-head .dy-refresh-btn:hover {
      background: var(--theme-color, #3b82f6);
      color: #fff;
    }
  }
</style>
