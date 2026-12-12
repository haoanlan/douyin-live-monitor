<template>
  <div
    class="douyin-page dy-stagger p-4"
    :class="{ 'dy-empty-fill': hostId && !filteredSessions.length && !loading }"
  >
    <!-- 面包屑统一由顶栏渲染（art-breadcrumb 会按 meta.activePath 显示"房间管理 / 场次历史"） -->

    <!--
      顶部汇总：原先是 6 张独立卡片（2×3），占 ~300px 且六张一模一样地叠着，
      用户在手机上一屏看不到几场。现在压成「场次历史」卡内的一条数据带：
      三个主指标在上（场次 / 钻石 / 礼物），三个次级在下（弹幕 / 用户 / 点赞），
      数字带单位、无图标、无独立卡面 —— 高度 ~90px，桌面下是一行六列。
    -->

    <!-- 工具条 -->
    <div class="art-card dy-toolbar session-toolbar mb-5">
      <div class="flex items-center justify-between gap-4 flex-wrap">
        <div class="flex items-center gap-2.5">
          <span class="font-bold text-g-900">场次历史</span>
          <span
            class="text-xs text-g-500"
            :class="{ 'opacity-60': !listReady }"
            style="transition: opacity 200ms cubic-bezier(0.23, 1, 0.32, 1)"
          >
            共 {{ filteredSessions.length }} 场<template v-if="dateRange">（已筛选）</template>
          </span>
        </div>
        <div class="dy-toolbar-actions">
          <el-date-picker
            v-model="dateRange"
            type="daterange"
            range-separator="~"
            start-placeholder="开始日期"
            end-placeholder="结束日期"
            value-format="YYYY-MM-DD"
            style="width: 260px"
            @change="onDateChange"
          />
          <el-button v-if="dateRange" @click="clearDate">清除</el-button>
          <el-dropdown
            v-if="canDelete && selectedIds.length"
            trigger="click"
            @command="onBatchCommand"
          >
            <!-- 定宽：:loading 会在图标前再插一个转圈，不定宽按钮会被撑宽（点了变长） -->
            <el-button type="primary" class="!min-w-[132px]" :loading="batchDownloading">
              <ArtSvgIcon icon="ri:check-double-line" class="mr-1" />
              批量 ({{ selectedIds.length }})
              <ArtSvgIcon icon="ri:arrow-down-s-line" class="ml-1" />
            </el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="download">
                  <ArtSvgIcon icon="ri:download-line" class="mr-1.5" />下载报告
                </el-dropdown-item>
                <el-dropdown-item command="delete" class="text-danger">
                  <ArtSvgIcon icon="ri:delete-bin-7-line" class="mr-1.5" />删除
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </div>

      <!--
        数据带：三个主指标 + 三个次级指标。
        数字带单位（场/钻/件/条/人/次），单位比数字小一号且灰一档 —— 和总览的 KPI 卡同一套读法；
        次级三项字号降一级，视觉上自然分成两层，但共用一个卡面，不会出现"六张一样的卡"。
      -->
      <div
        class="dy-stat-strip"
        :class="{ 'opacity-60': !listReady }"
        style="transition: opacity 200ms cubic-bezier(0.23, 1, 0.32, 1)"
      >
        <div
          v-for="(card, idx) in summaryCards"
          :key="card.label"
          class="dy-stat-strip__item"
          :class="{ 'is-sub': idx >= 3 }"
        >
          <div class="dy-stat-strip__v" :title="card.title">
            {{ card.value }}<span class="dy-stat-strip__u">{{ card.unit }}</span>
          </div>
          <div class="dy-stat-strip__l">{{ card.label }}</div>
        </div>
      </div>
    </div>

    <!--
      缺参 / 失败 两个整块状态原来嵌在下面那张「列表卡」内部，成了卡中卡
      （双层描边 + 额外内缩）。见 UI-AUDIT P2-16。
    -->
    <div v-if="!hostId && !loading" class="art-card px-5 py-8 mb-5">
      <div class="flex flex-col items-center text-center">
        <div class="size-11 rounded-full flex-cc bg-theme/10 mb-3">
          <ArtSvgIcon icon="ri:live-line" class="text-xl text-theme" />
        </div>
        <div class="text-sm font-medium text-g-900">请先选择要查看的主播</div>
        <p class="mt-1.5 text-xs text-g-600">
          场次历史按主播查询，请从「房间管理」点进某个房间查看它的场次。
        </p>
        <el-button class="mt-4" type="primary" plain @click="router.push('/douyin/rooms')">
          <ArtSvgIcon icon="ri:arrow-left-line" class="mr-1" />
          去房间管理
        </el-button>
      </div>
    </div>

    <!-- 失败：明确区别于「没有数据」，并给重试入口（P0-3） -->
    <QueryErrorState
      v-else-if="queryError"
      class="mb-5"
      :message="queryError"
      :retrying="loading"
      @retry="refresh"
    />

    <!-- 场次列表 -->
    <div
      v-if="!queryError"
      class="art-card p-5 mb-5"
      :class="{ 'dy-empty-card': hostId && !filteredSessions.length && !loading }"
    >
      <!--
        首屏骨架：与真实行同形（36px 头像 + 标题 + 次行 + 右侧数值），只在首次加载时出现。
        原来这里是 v-loading 全屏遮罩 —— 卡片里一片白板转圈，数据回来后整块高度一次性撑开。
      -->
      <div v-if="hostId && !listReady && !queryError" class="flex flex-col gap-2.5 relative">
        <!--
          与真实 .session-row 同形：主行（36 头像 + 标题/时间两行 + 状态标签）
          + 数据行（mt-2.5 pt-2.5 border-t + 三个指标）。
          原来只画了主行，每行矮 37px、6 行差 222px —— 数据到达时整块往下长。
        -->
        <div v-for="i in skeletonRows" :key="i" class="rounded-xl bg-g-100/50 px-4 py-3">
          <div class="flex items-center gap-3">
            <el-skeleton-item variant="circle" style="width: 36px; height: 36px" />
            <div class="flex-1 min-w-0">
              <div class="text-sm">
                <el-skeleton-item
                  variant="text"
                  style="width: 46%; height: 13px; vertical-align: middle"
                />
              </div>
              <div class="text-xs mt-0.5">
                <el-skeleton-item
                  variant="text"
                  style="width: 30%; height: 12px; vertical-align: middle"
                />
              </div>
            </div>
            <el-skeleton-item variant="text" style="width: 56px; height: 24px" />
          </div>
          <div
            class="flex items-center gap-4 mt-2.5 pt-2.5 border-t border-dashed border-t-d text-xs"
          >
            <el-skeleton-item variant="text" style="width: 64px; height: 16px" />
            <el-skeleton-item variant="text" style="width: 64px; height: 16px" />
            <el-skeleton-item variant="text" style="width: 72px; height: 16px" />
          </div>
        </div>
      </div>

      <div
        v-else-if="listReady"
        :class="[
          loading ? 'opacity-60' : '',
          { 'dy-empty-body': hostId && !filteredSessions.length && !loading }
        ]"
        style="transition: opacity 200ms cubic-bezier(0.23, 1, 0.32, 1)"
      >
        <TransitionGroup name="dy-list" tag="div" class="flex flex-col gap-2.5 relative" appear>
          <div
            v-for="row in pageSessions"
            :key="row.id"
            class="session-row rounded-xl bg-g-100/50 px-4 py-3 c-p group"
            role="button"
            tabindex="0"
            :aria-label="`查看场次 #${row.id} 详情`"
            @click="router.push(`/douyin/detail/${row.id}`)"
            @keydown.enter.prevent="router.push(`/douyin/detail/${row.id}`)"
            @keydown.space.prevent="router.push(`/douyin/detail/${row.id}`)"
          >
            <!-- 主行 -->
            <div class="session-row__main flex items-center gap-3">
              <el-checkbox
                v-if="canDelete"
                :model-value="selectedIds.includes(row.id)"
                class="-ml-1 shrink-0"
                @click.stop
                @change="toggleSelect(row.id)"
              />
              <el-avatar :size="36" :src="row.streamer_avatar" class="shrink-0">{{
                row.streamer_name?.[0] || '场'
              }}</el-avatar>
              <div class="session-row__title flex-1 min-w-0">
                <div class="font-medium text-sm truncate text-g-900">{{
                  row.title || '场次 #' + row.id
                }}</div>
                <!--
                  时间行：桌面显示「开始 → 截止 · 时长」，**窄屏只显示开始时间**
                  （用户要求：截至时间与时长不用显示）。
                  拆成两个 span 而不是在 JS 里判断视口 —— 纯 CSS 切换，不引入响应式 JS。
                  fmtSessionRange(start, null) 正好只返回开始那一段。
                -->
                <div class="text-xs text-g-500 truncate mt-0.5">
                  <span class="session-row__time-full">
                    {{ fmtSessionRange(row.started_at, row.ended_at) }}
                    <template v-if="row.duration_min">
                      · {{ formatDuration(row.duration_min) }}</template
                    >
                  </span>
                  <span class="session-row__time-start">{{
                    fmtSessionRange(row.started_at, null)
                  }}</span>
                </div>
              </div>
              <el-tag
                :type="row.is_live ? 'danger' : 'info'"
                size="small"
                effect="light"
                class="session-row__status shrink-0 !border-none"
              >
                {{ row.is_live ? '直播中' : '已结束' }}
              </el-tag>
            </div>
            <!-- 数据行（操作按钮放在这一行末尾，天然对齐统计数字） -->
            <div
              class="session-row__stats flex items-center gap-4 mt-2.5 pt-2.5 border-t border-dashed border-t-d text-xs text-g-600 flex-wrap"
            >
              <span class="flex items-center gap-1">
                <ArtSvgIcon icon="ri:diamond-line" class="text-g-400" />{{
                  fmtNum(row.total_diamonds)
                }}
              </span>
              <!--
                礼物件数（gift_count）已按用户要求移除：手机上一行要放
                「钻石 + 礼物 + 弹幕 + 用户 + 两个操作按钮」，最挤的那个（礼物件数）
                把操作按钮顶到了第二行。删掉后按钮回到同一行右侧。
              -->
              <span class="flex items-center gap-1">
                <ArtSvgIcon icon="ri:chat-3-line" class="text-g-400" />{{
                  fmtNum(row.danmaku_count)
                }}
              </span>
              <span class="flex items-center gap-1">
                <ArtSvgIcon icon="ri:user-3-line" class="text-g-400" />{{ fmtNum(row.user_count) }}
              </span>
              <!--
                操作按钮放在**统计行内**（ml-auto 靠右），不再挂在标题行或用绝对定位。
                原来窄屏把它们绝对定位到卡片右下角，实测按钮 421~461 而统计行 432~459 ——
                图标正好跨在虚线分隔线上，既不属于标题行也不属于统计行（用户："按钮被挤的错位了"）。
                放进统计行后天然对齐，统计行也不必再留 74px 内边距。
              -->
              <div
                class="session-row__actions flex items-center gap-1.5 shrink-0 ml-auto"
                @click.stop
              >
                <el-tooltip content="下载报告" placement="top" :hide-after="0">
                  <button
                    class="dy-pressable size-8 rounded-lg flex-cc bg-g-100/70 text-g-500 hover:bg-theme/10 hover:text-theme disabled:opacity-50 disabled:cursor-not-allowed"
                    :disabled="downloadingId !== null"
                    aria-label="下载报告"
                    @click="downloadReport(row.id)"
                  >
                    <ArtSvgIcon
                      :icon="downloadingId === row.id ? 'ri:loader-4-line' : 'ri:download-line'"
                      class="text-base"
                      :class="downloadingId === row.id ? 'animate-spin' : ''"
                    />
                  </button>
                </el-tooltip>
                <button
                  v-if="canDelete"
                  class="dy-pressable size-8 rounded-lg flex-cc bg-g-100/70 text-g-500 hover:bg-danger/10 hover:text-danger"
                  aria-label="删除场次"
                  @click="remove(row)"
                >
                  <ArtSvgIcon icon="ri:delete-bin-7-line" class="text-base" />
                </button>
              </div>
            </div>
          </div>
        </TransitionGroup>
        <!-- 只有真的选了主播才谈"这个主播没有场次"：没有 hostId 时上面那张引导卡已经说明原因 -->
        <el-empty
          v-if="hostId && !filteredSessions.length && !loading"
          :description="dateRange ? '该时间段内没有场次' : '该主播暂无场次'"
        />
      </div>

      <div v-if="filteredSessions.length" class="flex justify-end mt-4">
        <!--
          分页（按用户要求）：
            · layout 加 jumper：可以直接输入页数跳转
            · pager-count=7（Element 默认）：实测压到 5 时第 4 页会显示成
              「1 … 3 4 5 … 16」—— **前后两个省略号**，看着乱（用户反馈）。
              7 的时候中间页是「1 2 3 4 5 6 … 16」，通常只一个省略号。
            · 首页/末页的「上一页/下一页」由 CSS 隐藏（disabled 状态直接不显示）
            · **手机端不摆号码**（见 douyin-mobile.scss）：
              Element 的页码在中间页天然是「1 … 3 4 5 6 7 … 16」——**前后两个省略号**，
              而且 9 个槽位 + 两个箭头 = 352px，超过卡片内容宽 330px，只能被压窄。
              窄屏改成显示「当前页 / 总页数」+ 箭头 + 跳页框：没有省略号、也不挤。
        -->
        <div class="flex items-center justify-end gap-3 w-full">
          <!-- 窄屏专用指示器；sm 以上隐藏，桌面仍看完整页码 -->
          <span class="sm:hidden text-xs text-g-600 whitespace-nowrap tabular-nums">
            {{ page }} / {{ totalPages }}
          </span>
          <el-pagination
            v-model:current-page="page"
            :page-size="pageSize"
            :total="filteredSessions.length"
            layout="prev, pager, next, jumper"
            :pager-count="7"
            background
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
  import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { fetchSessions, deleteSession, getReportUrl, type Session } from '@/api/douyin'
  import { usePermissionStore } from '@/store/modules/permission'
  import { fmtNum, fmtFull, fmtSessionRange, formatDuration } from '@/utils/format'
  import { apiErrorMessage } from '@/utils/douyin-error'
  import { markDataDirty } from '@/utils/data-freshness'
  import { downloadWithAuth } from '@/utils/download'

  defineOptions({ name: 'DouyinSessions' })

  const route = useRoute()
  const router = useRouter()
  /*
   * 删除场次改成按 action 校验（后端同步加了 requireAction('session.delete')）。
   * 原来这里只认 isAdmin：角色管理里勾了「删除场次」的非超管角色，界面上根本看不到按钮。
   * 超管在 hasPerm 里恒为 true，所以对管理员行为没有任何变化。
   */
  const permissionStore = usePermissionStore()
  const can = (action: string) => permissionStore.hasPerm(action)
  const canDelete = computed(() => can('session.delete'))

  const sessions = ref<Session[]>([])
  const hostId = ref((route.query.hostId as string) || '')
  const loading = ref(true)
  /**
   * 当前 sessions 里装的是哪个直播间的场次。
   *
   * 这页是 keep-alive 的：从 A 房间切到 B 房间时，sessions 里还是 A 的列表，
   * 而新列表要等一个请求来回 —— 这段时间模板照旧把 A 的行渲染出来，
   * 表现就是「先显示别的直播间的场次，再闪现成本房间的」（用户反复反馈）。
   * 用 listHostId 标记归属：列表只在「归属 == 当前 hostId」时才渲染，其余显示骨架。
   */
  const listHostId = ref('')
  const listReady = computed(() => Boolean(hostId.value) && listHostId.value === hostId.value)
  /**
   * 骨架行数：切房间时按「上一份列表当前页的行数」画骨架，
   * 卡片高度和切换前一致，数据到达时不会整块往下缩/长（首屏仍是 6 行）。
   */
  const skeletonRows = computed(() => Math.min(sessions.value.length, pageSize) || 6)
  /** 取数失败的真实原因；非空时页面显示错误态而不是空态（P0-3） */
  const queryError = ref('')
  const selectedIds = ref<number[]>([])
  const dateRange = ref<[string, string] | null>(null)
  const page = ref(1) /** 正在生成/下载的报告 id，用于禁用重复点击 */
  const downloadingId = ref<number | null>(null)
  const batchDownloading = ref(false)
  const pageSize = 10

  /*
   * 数据带的六项：六项同字号（主次只靠灰度，不靠字号），长度由格式压住。
   *
   * 长度规则（目标 ≤6 个字符，16px 在任何手机上都不会截断）：
   *   · 整数部分 ≤2 位：保留两位小数 → 1.85亿 / 39.29万
   *   · 整数部分 3 位：一位小数     → 487.9亿 / 687.6万
   *   · 整数部分 ≥4 位：不要小数     → 7069万 / 1728万
   * 另外去掉多余的零（191.00亿 → 191亿）。只在本页做，不动全局 fmtNum。
   *
   * 注意：这里**故意不用数组解构**（[digits, unit]）。上一版用解构，压缩后
   * 两个变量名与函数里的临时变量撞名，"7069" + "7069.62" 拼成了 "70697069.62"，
   * 手机上显示成 "706970…"（用户截图里的那个）。写法保守一点，压缩后也不会变味。
   */
  const trimZeros = (s: string) =>
    s.replace(/(\.\d*?)0+(?=[万亿])/, '$1').replace(/\.(?=[万亿])/, '')
  const sumOf = (key: string) => sessions.value.reduce((s, x) => s + ((x as any)[key] || 0), 0)
  const fmtStat = (n: number) => {
    const shown = fmtNum(n)
    const matched = /^([\d.]+)([万亿])$/.exec(shown)
    if (!matched) return shown
    const digitsPart = matched[1]
    const unitChar = matched[2]
    const dotAt = digitsPart.indexOf('.')
    const intLen = dotAt >= 0 ? dotAt : digitsPart.length
    if (intLen >= 4) return digitsPart.slice(0, intLen) + unitChar
    if (intLen <= 2) return trimZeros(shown)
    const scaled = Number(n) / (unitChar === '亿' ? 1e8 : 1e4)
    return String(Math.round(scaled * 10) / 10) + unitChar
  }
  const summaryCards = computed(() => [
    {
      label: '场次',
      unit: '场',
      value: fmtNum(sessions.value.length),
      title: `${sessions.value.length} 场`
    },
    {
      label: '总钻石',
      unit: '钻',
      value: fmtStat(sumOf('total_diamonds')),
      title: fmtFull(sumOf('total_diamonds'))
    },
    {
      label: '总礼物',
      unit: '件',
      value: fmtStat(sumOf('gift_count')),
      title: fmtFull(sumOf('gift_count'))
    },
    {
      label: '总弹幕',
      unit: '条',
      value: fmtStat(sumOf('danmaku_count')),
      title: fmtFull(sumOf('danmaku_count'))
    },
    {
      label: '总用户',
      unit: '人',
      value: fmtStat(sumOf('user_count')),
      title: fmtFull(sumOf('user_count'))
    },
    {
      label: '总点赞',
      unit: '次',
      value: fmtStat(sumOf('stats_like')),
      title: fmtFull(sumOf('stats_like'))
    }
  ])

  const filteredSessions = computed(() => {
    const from = dateRange.value?.[0]
    const to = dateRange.value?.[1]
    if (!from && !to) return sessions.value
    return sessions.value.filter((s) => {
      const d = String(s.started_at || '').substring(0, 10)
      if (!d) return true
      if (from && d < from) return false
      if (to && d > to) return false
      return true
    })
  })

  /** 总页数（窄屏的「当前页 / 总页数」指示器用，桌面仍看 Element 的页码） */
  const totalPages = computed(() =>
    Math.max(1, Math.ceil(filteredSessions.value.length / pageSize))
  )

  const pageSessions = computed(() => {
    const start = (page.value - 1) * pageSize
    return filteredSessions.value.slice(start, start + pageSize)
  })

  function onDateChange() {
    page.value = 1
  }

  function clearDate() {
    dateRange.value = null
    page.value = 1
  }

  /**
   * 请求序号（竞态守卫）。
   *
   * 同一个页面有三条路径会调 refresh()：15 秒轮询、路由 query.hostId 变化、keep-alive 重新激活。
   * 它们的响应**不保证按发起顺序返回** —— 旧房间那次晚到，就会把新房间的列表覆盖掉，
   * 表现就是「偶发地，场次历史里出现了别的直播间的场次」（网络越慢越容易撞上；
   * 不是浏览器缓存 —— 每次请求的 URL 都带不同的 hostId）。
   * 每次发请求递增；回来时序号或 hostId 对不上就丢弃这次结果。
   */
  let refreshSeq = 0

  /**
   * 拉取场次列表。
   *
   * P0-3 修复点：原来第一行是 `if (!hostId.value) return`，
   * 而 `loading` 初值为 true、只在 refresh 的 finally 里被置 false ——
   * 于是「直接打开 /douyin/sessions（没有 hostId）」时页面**永久转圈**，
   * 空态永远不会出现，看起来像一直在加载。
   *
   * 现在：没有 hostId 就明确进入「缺参数」空态并结束 loading；
   * 请求失败则进入错误态（带重试），而不是静默显示空列表。
   */
  async function refresh() {
    const reqHostId = hostId.value
    if (!reqHostId) {
      refreshSeq++
      sessions.value = []
      listHostId.value = ''
      queryError.value = ''
      loading.value = false
      return
    }
    const seq = ++refreshSeq
    /*
     * 只有「换了直播间 / 首次进入」才出骨架。
     * 同一房间的 15 秒轮询、删除后刷新都不该让列表闪一下。
     * 原来判的是 `!sessions.value.length`：切房间时列表非空 → 不出骨架，
     * 于是上一个房间的行一直挂在那儿，直到新数据回来才被换掉。
     */
    if (listHostId.value !== reqHostId) loading.value = true
    try {
      const rows = await fetchSessions(reqHostId)
      // 期间换了直播间（或又发起了新请求）→ 这份是过期数据，丢掉
      if (seq !== refreshSeq || reqHostId !== hostId.value) return
      sessions.value = rows
      listHostId.value = reqHostId
      queryError.value = ''
    } catch (e) {
      if (seq !== refreshSeq || reqHostId !== hostId.value) return
      queryError.value = apiErrorMessage(e, '场次列表加载失败')
    } finally {
      if (seq === refreshSeq) loading.value = false
    }
  }

  function toggleSelect(id: number) {
    if (selectedIds.value.includes(id)) {
      selectedIds.value = selectedIds.value.filter((x) => x !== id)
    } else {
      selectedIds.value = [...selectedIds.value, id]
    }
  }

  /**
   * 下载单场报告图片。
   *
   * P0-1 修复点：原来用 `window.open(getReportUrl(id))` —— 浏览器导航不带
   * Authorization 头，而后端对所有 /api/* 都要求 Bearer 认证，新标签只会显示
   * {"error":"未授权，请先登录"}，这个按钮永远不可能成功。
   * 现在改为带 token 取 blob 再触发保存。
   */
  async function downloadReport(id: number) {
    if (downloadingId.value !== null) return
    downloadingId.value = id
    try {
      // 报告可能由后端现生成（要渲染截图），耗时较长，加载态给足提示
      const name = await downloadWithAuth(getReportUrl(String(id)), `report_${id}.jpg`)
      ElMessage.success(`已保存 ${name}`)
    } catch (e) {
      ElMessage.error(apiErrorMessage(e, '报告下载失败'))
    } finally {
      downloadingId.value = null
    }
  }

  async function downloadSelectedReports() {
    const ids = [...selectedIds.value]
    if (!ids.length || batchDownloading.value) return
    batchDownloading.value = true
    let ok = 0
    const failed: string[] = []
    try {
      // 串行下载：并发打开多个保存对话框会被浏览器拦截，
      // 且后端每个报告都要渲染截图，串行也更稳。
      for (const id of ids) {
        try {
          await downloadWithAuth(getReportUrl(String(id)), `report_${id}.jpg`)
          ok++
        } catch (e) {
          failed.push(`#${id}（${apiErrorMessage(e, '失败')}）`)
        }
      }
    } finally {
      batchDownloading.value = false
    }
    if (ok) ElMessage.success(`已下载 ${ok} 份报告`)
    if (failed.length) {
      ElMessage.error(`${failed.length} 份下载失败：${failed.join('、')}`)
    }
  }

  function onBatchCommand(cmd: string) {
    if (cmd === 'download') downloadSelectedReports()
    else if (cmd === 'delete') removeSelected()
  }

  async function remove(row: Session) {
    try {
      await ElMessageBox.confirm(`确定删除场次 #${row.id} 及全部数据？`, '删除确认', {
        type: 'warning',
        /*
         * 窄屏不锁页面滚动（同 e703bf4 状态监控页的做法）：
         * lockScroll 默认 true，打开时给 body 加 overflow:hidden —— 手机浏览器据此
         * 收起工具栏 / 滚动条消失，视口尺寸随之变化，弹窗背后内容就会左右抖一下。
         * 遮罩本身仍挡住点击，移动端锁滚动没有收益，关掉即可。
         */
        lockScroll: !(
          typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches
        )
      })
    } catch {
      return
    }
    try {
      await deleteSession(String(row.id))
    } catch (e) {
      // 失败必须说清楚：以前这里是裸 await，异常逃逸后界面还会提示「已删除」（UI-AUDIT P1-12）
      ElMessage.error(apiErrorMessage(e, '删除失败'))
      return
    }
    ElMessage.success('已删除')
    markDataDirty() // 总览/合并报表的数字已变，切回时强制重载
    selectedIds.value = selectedIds.value.filter((x) => x !== row.id)
    refresh()
  }

  async function removeSelected() {
    const ids = selectedIds.value
    if (!ids.length) return
    try {
      await ElMessageBox.confirm(`确定删除选中的 ${ids.length} 场数据？`, '删除确认', {
        type: 'warning',
        /*
         * 窄屏不锁页面滚动（同 e703bf4 状态监控页的做法）：
         * lockScroll 默认 true，打开时给 body 加 overflow:hidden —— 手机浏览器据此
         * 收起工具栏 / 滚动条消失，视口尺寸随之变化，弹窗背后内容就会左右抖一下。
         * 遮罩本身仍挡住点击，移动端锁滚动没有收益，关掉即可。
         */
        lockScroll: !(
          typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches
        )
      })
    } catch {
      return
    }
    let ok = 0
    const failed: string[] = []
    for (const id of ids) {
      try {
        await deleteSession(String(id))
        ok++
      } catch (e) {
        failed.push(`#${id} ${apiErrorMessage(e, '失败')}`)
      }
    }
    if (ok) {
      ElMessage.success(`已删除 ${ok} 场`)
      markDataDirty() // 同上：批量删比单删更需要立刻反映到总览
    }
    if (failed.length) {
      ElMessage.error(
        `${failed.length} 场删除失败：${failed.slice(0, 3).join('、')}${failed.length > 3 ? ' 等' : ''}`
      )
    }
    selectedIds.value = []
    refresh()
  }

  watch(
    () => route.query.hostId,
    (val) => {
      /*
       * 已经离开本页就不要再动状态。
       *
       * 点进某一场的详情（/douyin/detail/:id）时，query 里不再有 hostId，
       * 这个 watch 照样会被触发；原来会把 hostId 清空 → 本页在「离开动画」的 175ms 里
       * 重渲染成 `!hostId` 的空态「请先选择要查看的主播」，
       * 表现就是"从场次历史进场次详情时闪一帧空状态"（用户反馈）。
       * 只有当前路由仍是本页时才响应（路由切换的清理应该由 onDeactivated / 下次进入时做）。
       */
      if (!route.path.startsWith('/douyin/sessions')) return
      const nextHostId = (val as string) || ''
      /*
       * 同一个主播就只刷新数据，不动页码。
       * 进详情时 query.hostId 变 undefined（被上面的 return 挡掉），
       * 返回列表时又变回原来的值 —— 原来这里会当成「换了主播」，
       * 把 page 打回 1，于是从场次详情返回永远回到第一页（用户反馈）。
       */
      if (nextHostId === hostId.value) {
        refresh()
        return
      }
      hostId.value = nextHostId
      selectedIds.value = []
      page.value = 1
      refresh()
    }
  )

  let timer: number | undefined

  function stopPolling() {
    if (timer) clearInterval(timer)
    timer = undefined
  }

  function startPolling() {
    stopPolling()
    timer = window.setInterval(() => {
      // 切走时由 onDeactivated 停表；这里再挡一层"浏览器标签页被隐藏"
      if (document.visibilityState === 'visible') refresh()
    }, 15000)
  }

  // keep-alive：切回来刷新并恢复轮询、切走停止。
  // 旧版只在 onUnmounted 清定时器，而这页被缓存（且 isHideTab，标签关不掉）→
  // 停在任何其他页面时它都还在每 15s 请求（实测复现，UI-AUDIT P1-7）。
  let activatedOnce = false
  onMounted(() => {
    refresh()
    startPolling()
  })
  onActivated(() => {
    // 首次挂载时 mounted 与 activated 都会触发，跳过以免重复请求
    if (!activatedOnce) {
      activatedOnce = true
      return
    }
    /*
     * 本页是 keep-alive 的：重新激活时 `hostId` 还是上次停留时那个直播间，
     * 而 URL 上的 query.hostId 可能已经换成另一个房间（从房间管理点进来）。
     * 先按 URL 校准再 refresh，否则会拿旧 id 发一次请求 —— 它要是晚到，
     * 就会把新房间的列表覆盖成旧房间的（「场次历史里出现别的直播间的场次」）。
     */
    const q = (route.query.hostId as string) || ''
    if (q !== hostId.value) {
      hostId.value = q
      selectedIds.value = []
      page.value = 1
    }
    refresh()
    startPolling()
  })
  onDeactivated(() => stopPolling())
  onUnmounted(() => stopPolling())
</script>

<style scoped>
  /*
   * 数据带（模板顶部有说明）：手机 3×2、桌面一行六列；只有卡面、没有六张卡。
   * 项间用 1px 竖线分隔，主/次靠字号和灰度区分，不用图标 —— 图标在这里只是噪音。
   */
  .dy-stat-strip {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    row-gap: 12px;
    margin-top: 13px;
    padding-top: 12px;
    border-top: 1px solid var(--art-gray-200);
  }

  .dy-stat-strip__item {
    min-width: 0;
    padding-left: 12px;
  }

  .dy-stat-strip__item:nth-child(3n + 1) {
    padding-left: 0;
  }

  .dy-stat-strip__item:not(:nth-child(3n + 1)) {
    border-left: 1px solid var(--art-gray-200);
  }

  .dy-stat-strip__v {
    font-size: 16px;
    font-weight: 600;
    line-height: 1.1;
    color: var(--art-gray-900);
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.01em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .dy-stat-strip__u {
    margin-left: 2px;
    font-size: 11px;
    font-weight: 500;
    color: var(--art-gray-500);
    letter-spacing: 0;
  }

  .dy-stat-strip__l {
    margin-top: 3px;
    font-size: 11px;
    color: var(--art-gray-500);
  }

  /* 次级三项：只降灰度，不降字号 —— 六个数字必须同字号（用户明确要求） */
  .dy-stat-strip__item.is-sub .dy-stat-strip__v {
    color: var(--art-gray-700);
  }

  @media (min-width: 768px) {
    .dy-stat-strip {
      display: flex;
    }

    .dy-stat-strip__item {
      flex: 1 1 0;
      padding-left: 16px;
      border-left: 1px solid var(--art-gray-200);
    }

    .dy-stat-strip__item:nth-child(3n + 1) {
      padding-left: 16px;
    }

    .dy-stat-strip__item:first-child {
      padding-left: 0;
      border-left: none;
    }

    .dy-stat-strip__v {
      font-size: 20px;
    }
  }

  /*
   * 工具条输入框：只保留"灰底 + 无描边 + 聚焦描边"这套观感。
   * 原来这里把输入框/按钮/日期选择器都改成 10px，而其它页是 element-plus 默认 6px ——
   * 同类控件两种圆角（审计 P2-9）。全局口径见 assets/styles/custom/douyin-toolbar.scss
   * （明确"回到官方默认 6px"），所以这里删掉圆角覆盖，跟随全局。
   */
  :deep(.session-toolbar .el-input__wrapper) {
    background: var(--art-gray-100);
    box-shadow: none;
    transition: box-shadow var(--dy-dur-fast) ease;
  }

  :deep(.session-toolbar .el-input__wrapper:hover) {
    box-shadow: 0 0 0 1px var(--art-gray-400) inset;
  }

  :deep(.session-toolbar .el-input__wrapper.is-focus) {
    box-shadow: 0 0 0 1px var(--theme-color) inset;
  }

  /*
   * 场次行：可点进行详情。
   * 进出场用全局 `.dy-list-*`（见 assets/styles/custom/douyin-motion.scss），
   * 原来这里是 `transition: all 0.35s ease` —— transition-all 会过渡到布局属性上，
   * 而且退出用 scale(0.98)、进场用 translateY(8px)，方向不一致会显得"散"。
   */
  .session-row {
    transition: background-color var(--dy-dur-fast) ease;
  }

  @media (hover: hover) and (pointer: fine) {
    .session-row:hover {
      background-color: var(--art-gray-100);
    }
  }

  .session-row:active {
    background-color: var(--art-gray-100);
  }

  .session-row:focus-visible {
    outline: none;
    box-shadow:
      0 0 0 2px var(--dy-focus-ring),
      0 0 0 4px var(--theme-color);
  }

  /*
   * 时间行：窄屏只留开始时间（用户要求：截至时间与时长不用显示）。
   * 纯 CSS 切换，两个 span 里只有一个是 display 非 none 的，屏幕阅读器也只会读到可见的那个。
   */
  .session-row__time-start {
    display: none;
  }

  @media (max-width: 800px) {
    .session-row__time-full {
      display: none;
    }

    .session-row__time-start {
      display: inline;
    }
  }

  /* MOBILE-STATS-NOWRAP -------------------------------------------------------
 * 手机端（<=640px）把「三项指标 + 两个操作按钮」压在同一行。
 * 原来在 370px 宽度下：指标区 + 两个 32px 按钮放不下 → flex-wrap 把按钮挤到第二行
 * （截图：2026/10/01 那张卡片）。这里用 :has() 选中"含操作按钮的那一行"，
 * 禁止换行 + 缩字号/间距 + 按钮压到 28px，保证单行放下。
 */
  @media (max-width: 640px) {
    div:has(> .session-row__actions) {
      flex-wrap: nowrap;
      gap: 6px;
      font-size: 12px;
      line-height: 1.3;
    }
    div:has(> .session-row__actions) > span {
      white-space: nowrap;
      min-width: 0;
    }
    div:has(> .session-row__actions) > span .ArtSvgIcon,
    div:has(> .session-row__actions) > span svg {
      flex-shrink: 0;
    }
    .session-row__actions {
      gap: 4px;
      margin-left: auto;
    }
    .session-row__actions > button {
      width: 28px;
      height: 28px;
    }
  }

  /*
   * 空态撑满（与趋势页 1a9b04b 同一套做法）。
   *
   * 只有「整页没有可显示的内容」时才给根节点挂 .dy-empty-fill：根节点变成一列
   * 定高容器，空卡用 flex:1 吃掉剩下的空间并居中。有数据时类名不生效，
   * 原有布局一行都不动。
   *
   * 选择器写三个类（0,3,0）：douyin-motion.scss 的 @media(min-width:769px)
   * .douyin-page.p-4 给桌面端留了 20px 底边距，同权重时谁后注入谁赢，
   * 这里稳定压过它，并把空态的底边距清零（空卡自己已经撑到底）。
   */
  @media (min-width: 641px) {
    .douyin-page.dy-stagger.dy-empty-fill {
      display: flex;
      flex-direction: column;
      min-height: var(--art-full-height, calc(100dvh - 60px));
      padding-bottom: 0;
    }

    .art-card.dy-empty-card {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      margin-bottom: 0;
    }

    /* 场次页的空态卡里还有一层容器包着 el-empty，让它也参与 flex 撑开 */
    .dy-empty-card > .dy-empty-body {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      min-height: 280px;
    }
  }
</style>
