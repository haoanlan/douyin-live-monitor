<template>
  <div
    class="douyin-page dy-stagger p-4"
    :class="{ 'dy-empty-fill': !filteredRooms.length && !loading && !queryError }"
  >
    <!-- 工具条 -->
    <div
      class="art-card dy-toolbar room-toolbar mb-5 flex items-center justify-between gap-4 flex-wrap"
    >
      <div class="flex items-center gap-3">
        <div class="size-9 rounded-lg flex-cc bg-theme/10 shrink-0">
          <ArtSvgIcon icon="ri:live-line" class="text-base text-theme" />
        </div>
        <div>
          <div class="dy-toolbar-title">房间管理</div>
          <div class="flex items-center gap-2.5 mt-1.5 text-xs text-g-500">
            <span class="flex items-baseline gap-1">
              <b class="dy-count text-g-900">{{ rooms.length }}</b
              > 个房间
            </span>
            <span class="w-px h-3 bg-g-300" />
            <span class="flex items-baseline gap-1">
              <b class="dy-count text-success">{{ connectedCount }}</b
              >监控中
            </span>
            <span class="w-px h-3 bg-g-300" />
            <span class="flex items-baseline gap-1">
              <b class="dy-count text-warning">{{ pausedCount }}</b
              >已暂停
            </span>
            <!-- 顶部统计跟随筛选，明确说明当前是"筛选后"的口径 -->
            <template v-if="search.trim()">
              <span class="w-px h-3 bg-g-300" />
              <span class="text-g-600">已筛选出 {{ filteredRooms.length }} 个</span>
            </template>
          </div>
        </div>
      </div>
      <div class="dy-toolbar-actions">
        <!-- P0-5：文案与行为一致 —— 这是本地过滤，不是跳转查询 -->
        <el-input
          v-model="search"
          placeholder="筛选房间号或主播名"
          style="width: 220px"
          clearable
          @keyup.esc="clearSearch"
        >
          <template #prefix>
            <ArtSvgIcon icon="ri:search-line" class="text-g-400" />
          </template>
        </el-input>
        <el-button v-if="can('room.add')" type="primary" @click="openAdd">
          <ArtSvgIcon icon="ri:add-line" class="mr-1" />
          添加房间
        </el-button>
      </div>
    </div>

    <!--
      首屏骨架：与真实卡片同形（3 列、48px 头像、右侧状态标签），不再是"转圈 + 一片空白"。
      只在**首次加载**（还没有任何数据）时显示：这页每 10 秒轮询一次，
      轮询时套骨架会一直闪（所以有数据时改成轻微变淡，见下面的 opacity）。
    -->
    <ElRow v-if="loading && !rooms.length" :gutter="20">
      <ElCol v-for="i in 9" :key="i" :sm="24" :md="12" :lg="8">
        <div class="art-card room-card relative px-5 py-4 mb-5">
          <div class="flex items-center gap-3.5">
            <el-skeleton-item variant="circle" style="width: 48px; height: 48px" />
            <div class="flex-1 min-w-0">
              <!-- 用真实字号行盒（text-base=22px / text-xs=16px），行高才与真实卡一致 -->
              <div class="text-base leading-snug">
                <el-skeleton-item
                  variant="text"
                  style="width: 62%; height: 16px; vertical-align: middle"
                />
              </div>
              <div class="flex items-center gap-1.5 mt-1 text-xs h-4">
                <el-skeleton-item
                  variant="text"
                  style="width: 42%; height: 12px; vertical-align: middle"
                />
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <span class="size-8 rounded-lg bg-g-100/70" />
              <span class="size-8 rounded-lg bg-g-100/70" />
            </div>
          </div>
          <!--
            数据区：真实卡下面还有一整段（虚线分隔 + 场次数 + 最近时间），
            mt-4 pt-3.5 border-t-dashed + 20px 主数值 = 51px。
            之前骨架漏了这一段，每张卡矮 51px × 3 行 = 153px。
          -->
          <div class="flex items-center justify-between mt-4 pt-3.5 border-t border-dashed border-t-d">
            <div class="flex items-center gap-1 h-5">
              <el-skeleton-item variant="text" style="width: 28px; height: 20px" />
              <div class="text-xs">
                <el-skeleton-item
                  variant="text"
                  style="width: 26px; height: 16px; vertical-align: middle"
                />
              </div>
            </div>
            <el-skeleton-item variant="text" style="width: 120px; height: 16px" />
          </div>
        </div>
      </ElCol>
    </ElRow>

    <!-- 有内容时的刷新：轻微变淡而不是盖一层白板（与本项目其它页一致） -->
    <div
      v-else
      :class="loading ? 'opacity-60' : ''"
      style="transition: opacity 200ms cubic-bezier(0.23, 1, 0.32, 1)"
    >
      <!-- 轮询/加载失败：明确说明，且不再每 10 秒弹一次 toast（P0-3/P0-4） -->
      <el-alert
        v-if="queryError"
        type="error"
        :closable="false"
        show-icon
        class="mb-5"
        title="房间列表加载失败"
      >
        <div class="flex items-center gap-3 flex-wrap">
          <span class="text-xs break-all">{{ queryError }}</span>
          <span class="text-xs">下方列表可能不是最新的。</span>
          <el-button size="small" type="primary" plain @click="refresh">重试</el-button>
        </div>
      </el-alert>

      <ElRow :gutter="20">
        <ElCol v-for="(row, idx) in filteredRooms" :key="row.room_id" :sm="24" :md="12" :lg="8">
          <div
            class="art-card room-card relative px-5 py-4 mb-5 c-p group"
            role="button"
            tabindex="0"
            :aria-label="`查看 ${displayName(row)} 的场次`"
            :style="{ animationDelay: `${Math.min(idx, 7) * 40}ms` }"
            @click="goSessions(row)"
            @keydown.enter.prevent="goSessions(row)"
            @keydown.space.prevent="goSessions(row)"
          >
            <div class="flex items-center gap-3.5">
              <!-- 头像（flex 消除 el-avatar 作为 inline 元素的基线间隙：
                   否则外层容器会比头像高 6px，导致录制绿点下坠到头像之外） -->
              <div class="relative shrink-0 flex">
                <el-avatar :size="48" :src="row.avatar">{{ avatarLetter(row) }}</el-avatar>
                <span
                  v-if="row.recording"
                  class="absolute -bottom-0.5 -right-0.5 size-3 rounded-full bg-success ring-2 ring-white"
                />
              </div>

              <!-- 主播名 + 状态 -->
              <div class="flex-1 min-w-0">
                <div
                  class="text-base font-medium truncate leading-snug"
                  :class="isNamePending(row) ? 'text-g-400' : 'text-g-900'"
                  :title="isNamePending(row) ? '主播名解析中（开播或解析成功后会更新）' : displayName(row)"
                >
                  {{ displayName(row) }}
                </div>
                <div class="flex items-center gap-1.5 mt-1">
                  <span class="size-1.5 rounded-full shrink-0" :class="dotClass(row)" />
                  <span class="text-xs text-g-600">{{ statusText(row) }}</span>
                </div>
              </div>

              <!-- 操作 -->
              <div class="flex items-center gap-1.5 shrink-0" @click.stop>
                <template v-if="can(row.enabled ? 'room.pause' : 'room.resume') || can('room.remove')">
                  <el-tooltip
                    :content="row.enabled ? '暂停监控' : '恢复监控'"
                    placement="top"
                    :hide-after="0"
                  >
                    <button
                      class="dy-pressable size-8 rounded-lg flex-cc bg-g-100/70 text-g-500 hover:bg-theme/10 hover:text-theme"
                      :aria-label="row.enabled ? '暂停监控' : '恢复监控'"
                      @click="row.enabled ? pause(row) : resume(row)"
                    >
                      <ArtSvgIcon
                        :icon="row.enabled ? 'ri:pause-line' : 'ri:play-line'"
                        class="text-base"
                      />
                    </button>
                  </el-tooltip>
                  <el-tooltip v-if="can('room.remove')" content="移除房间" placement="top" :hide-after="0">
                    <button
                      class="dy-pressable size-8 rounded-lg flex-cc bg-g-100/70 text-g-500 hover:bg-danger/10 hover:text-danger"
                      aria-label="移除房间"
                      @click.stop="openRemove(row)"
                    >
                      <ArtSvgIcon icon="ri:delete-bin-7-line" class="text-base" />
                    </button>
                  </el-tooltip>
                </template>
              </div>
            </div>

            <!-- 数据区 -->
            <div
              class="flex items-center justify-between mt-4 pt-3.5 border-t border-dashed border-t-d"
            >
              <!-- 卡片主数值：与统计卡/场次页统一为 20px（原来是 22px 这个游离档位） -->
              <div class="flex items-baseline gap-1">
                <span class="text-[20px] font-medium text-g-900 leading-none">{{
                  row.session_count ?? 0
                }}</span>
                <span class="text-xs text-g-500">场次</span>
              </div>
              <span class="text-xs text-g-500 truncate">
                {{ row.last_session_time ? '最近 ' + fmtTime(row.last_session_time) : '暂无直播' }}
              </span>
            </div>
          </div>
        </ElCol>
      </ElRow>
      <!-- 空态区分「一个房间都没有」与「筛选没匹配上」（P0-5 的诚实收尾） -->
      <div v-if="!filteredRooms.length && !loading && !queryError" class="art-card dy-empty-card px-5 py-4 mb-5">
        <el-empty
          :description="
            search.trim()
              ? `没有匹配「${search.trim()}」的房间`
              : '暂无房间，点击右上角添加'
          "
        />
        <div v-if="search.trim()" class="text-center -mt-2">
          <el-button size="small" text type="primary" @click="clearSearch">清除筛选</el-button>
        </div>
      </div>
    </div>

    <!--
      移除房间：两个动作分开呈现。
      「删除历史数据」不可逆 —— 原来点了它会**再弹一层确认框压在这个弹窗上**，
      两层弹窗叠着很乱。现在改成同一个弹窗内联确认：
      勾选"我知道"之后那个红按钮才可点，取消永远是安全的。
    -->
    <el-dialog
      v-model="removeVisible"
      title="移除房间"
      width="440px"
      align-center
      :close-on-click-modal="false"
      @closed="onRemoveClosed"
    >
      <div class="text-sm text-g-800 leading-relaxed">
        要如何处理
        <b>{{ removeTarget ? displayName(removeTarget) : '' }}</b>
        <template v-if="removeTarget?.session_count">
          （已采集 <b>{{ removeTarget.session_count }}</b> 个场次）
        </template>
        ？
      </div>
      <div class="mt-3 rounded-xl bg-g-100/60 px-3.5 py-3 text-xs text-g-600 leading-relaxed">
        仅停止监控：<b>保留全部历史数据</b>，以后可以再添加回来继续采集。<br />
        删除历史数据：连同场次、弹幕、礼物、进场记录一起删除，<b>无法恢复</b>。
      </div>

      <!-- 有历史数据才需要这道二次确认；没有数据时删除本身没什么可丢的 -->
      <div
        v-if="removeTarget?.session_count"
        class="mt-3 rounded-xl border border-danger/30 bg-danger/5 px-3.5 py-3"
      >
        <el-checkbox v-model="confirmDeleteData" class="items-start remove-data-check">
          <span class="text-xs leading-5 text-g-700">
            我知道这会删除
            <b>{{ removeTarget.session_count }} 个场次</b>
            的弹幕、礼物与进场记录，且<b>无法恢复</b>
          </span>
        </el-checkbox>
      </div>

      <!--
        footer 排版与「确认暂停监控」那座弹窗统一（用户指定的基准样式）：
        取消 + 主操作**相邻、整体右对齐**，取消用默认带边框按钮（不是 text 无边框）。
        原来这里是 justify-between，把取消推到最左边，和别的弹窗不一致。
      -->
      <template #footer>
        <el-button @click="closeRemove">取消</el-button>
        <el-button type="primary" @click="removeKeepData">仅停止监控</el-button>
        <el-button
          type="danger"
          plain
          :disabled="Boolean(removeTarget?.session_count) && !confirmDeleteData"
          @click="removeWithData"
        >
          删除历史数据
        </el-button>
      </template>
    </el-dialog>

    <!-- 添加房间弹窗：标准 X + 遮罩禁用（约定见 detail 页注释，全站一致） -->
    <el-dialog
      v-model="showAdd"
      title="添加房间"
      width="420"
      class="add-room-dialog"
      align-center
      :close-on-click-modal="false"
    >
      <div v-if="!preview" class="mb-3">
          <label class="block text-sm text-g-700 mb-1.5">
            房间号 <span class="text-danger">*</span>
          </label>
          <el-input
            v-model="newRoomId"
            placeholder="请输入抖音房间号或抖音号"
            clearable
            @keyup.enter="doLookup"
          >
            <template #prefix>
              <ArtSvgIcon icon="ri:live-line" class="text-g-400" />
            </template>
          </el-input>
          <div class="mt-1.5 text-xs text-g-500">纯数字为房间号，含字母为抖音号</div>
        </div>

        <!-- 步骤 2：预览确认（避免加错房间） -->
        <div v-else class="mb-3">
          <div class="rounded-xl border border-t-d px-3.5 py-3">
            <div class="flex items-center gap-3">
              <div class="relative shrink-0 flex">
                <el-avatar :size="44" :src="preview.avatar">{{
                  (preview.nickname || preview.room_id)?.[0]
                }}</el-avatar>
              </div>
              <div class="flex-1 min-w-0">
                <div class="font-medium text-g-900 truncate">
                  {{ preview.nickname || '未获取到主播名' }}
                </div>
                <div class="flex items-center gap-1.5 mt-1">
                  <span class="size-1.5 rounded-full shrink-0" :class="previewDotClass" />
                  <span class="text-xs text-g-600">{{ previewStatusText }}</span>
                </div>
              </div>
            </div>
            <div class="mt-3 pt-3 border-t border-dashed border-t-d text-xs space-y-1.5">
              <div class="flex justify-between gap-3">
                <span class="text-g-500 shrink-0">房间号</span>
                <span class="text-g-900 font-mono truncate">{{ preview.room_id }}</span>
              </div>
              <div v-if="preview.room_title" class="flex justify-between gap-3">
                <span class="text-g-500 shrink-0">直播间标题</span>
                <span class="text-g-900 truncate">{{ preview.room_title }}</span>
              </div>
            </div>
          </div>
          <el-alert
            v-if="preview.already_monitored"
            type="warning"
            :closable="false"
            class="mt-2.5"
            title="该房间已在监控列表中，继续添加会提示重复"
          />
          <el-alert
            v-else-if="!preview.nickname && preview.room_status !== 'offline'"
            type="warning"
            :closable="false"
            class="mt-2.5"
            title="上游暂时无法确认该房间，请再确认房间号是否正确"
          />
          <div v-else-if="!preview.nickname" class="mt-2 text-xs text-g-500">
            该房间当前未开播，暂时拿不到主播资料；添加后开播会自动补全
          </div>
          <div class="mt-3">
            <label class="block text-sm text-g-700 mb-1.5">
              主播名 <span class="text-g-400">（选填）</span>
            </label>
            <el-input
              v-model="newRoomName"
              :placeholder="
                preview.nickname ? `留空则用「${preview.nickname}」` : '留空则自动获取'
              "
              clearable
            >
              <template #prefix>
                <ArtSvgIcon icon="ri:user-line" class="text-g-400" />
              </template>
            </el-input>
          </div>
        </div>

        <!--
          按钮移进 #footer（原来放在 body 里）：这样它的内边距、上边框、
          右对齐都由 Element 统一处理，和「确认暂停监控」那座弹窗长得一样。
          取消不再用 text 无边框样式，改为默认带边框按钮。
          label 一律「取消」—— 第 2 步原来写「返回修改」，行为其实是关闭弹窗，
          label 像"回上一步"，属于文案与行为不符。
        -->

      <!--
        min-w：`:loading` 会让 Element 在文字前**再插一个**转圈图标，按钮随之变宽
        （用户反馈"添加按钮点击会改变大小"）。两个按钮都给固定最小宽度，
        加载态与非加载态宽度一致（实测：非加载 104px、加载中 108px，所以给到 112px）。
      -->
      <template #footer>
        <el-button @click="closeAdd">取消</el-button>
        <el-button
          v-if="!preview"
          class="min-w-[112px]"
          type="primary"
          :loading="looking"
          :disabled="!newRoomId.trim()"
          @click="doLookup"
        >
          查询房间
        </el-button>
        <el-button v-else class="min-w-[112px]" type="primary" :loading="adding" @click="add">
          确认添加
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
  import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { ElMessage, ElMessageBox } from 'element-plus'
  // 统一的错误文案提取（utils/douyin-error.ts 就是从本页这段逻辑抽出去的公共实现，
  // 之前本页留了旧副本 → 同一后端错误在这里和其它页文案不同，且解不了 Blob 错误体）
  import { apiErrorMessage } from '@/utils/douyin-error'
  import {
    fetchRooms,
    addRoom,
    pauseRoom,
    resumeRoom,
    removeRoom,
    lookupRoom,
    type Room,
    type LookupResult,
  } from '@/api/douyin'
  import { useUserStore } from '@/store/modules/user'
  import { usePermissionStore } from '@/store/modules/permission'
  import { fmtTime } from '@/utils/format'

  defineOptions({ name: 'DouyinRooms' })

  const userStore = useUserStore()
  const isAdmin = computed(() => userStore.info.roles?.includes('R_SUPER') ?? false)

  /*
   * 细粒度操作权限：房间相关动作按 role_actions 里的 key 判断，
   * 不再是"要么全给管理员、要么整块隐藏"。超管恒真（见 permission store）。
   */
  const permissionStore = usePermissionStore()
  const can = (action: string) => permissionStore.hasPerm(action)

  const router = useRouter()
  const route = useRoute()
  const rooms = ref<Room[]>([])
  const loading = ref(true)
  const search = ref('')
  /** 取数失败的真实原因；非空时显示错误态而不是空列表（P0-3/P0-4） */
  const queryError = ref('')
  const showAdd = ref(false)
  const newRoomId = ref('')
  const newRoomName = ref('')
  const adding = ref(false)
  // 「添加房间」改为两步：先查询预览确认，再真正添加
  const preview = ref<LookupResult | null>(null)
  const looking = ref(false)

  /**
   * 搜索过滤（P0-5）。
   *
   * 原来输入框写着「搜索房间号或主播名」，但 `search` ref 从未参与过滤，
   * 回车只是 router.push 跳到场次页，且 sessions 接口只按 room_id 查 ——
   * 输入主播名必然查不到任何东西，承诺与行为不符。
   * 现在按本地列表真实过滤：房间号、主播名、直播间标题都能匹配。
   */
  /*
   * 固定顺序：启用的在前，组内按主播名（无名字用房间号）排。
   *
   * 后端 /api/rooms 的排序里带了 connected，而轻量轮询架构下 connected 会随
   * 「这一轮探测是否拿到结论 / 是否正在录制」变化，于是每次进页面卡片顺序都会跳。
   * 前端这里固定成不依赖运行状态的顺序，位置不再变动。
   */
  function stableSort(list: Room[]) {
    return list.slice().sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
      const an = String(a.name || a.room_id || '')
      const bn = String(b.name || b.room_id || '')
      return an.localeCompare(bn, 'zh-Hans-CN')
    })
  }

  const filteredRooms = computed(() => {
    const kw = search.value.trim().toLowerCase()
    if (!kw) return stableSort(rooms.value)
    return stableSort(
      rooms.value.filter((r) => {
        const hay = [r.room_id, r.name, r.roomTitle]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return hay.includes(kw)
      })
    )
  })

  /** 统计口径跟随筛选结果，避免"顶部数字与列表对不上" */
  const connectedCount = computed(() => filteredRooms.value.filter((r) => r.connected).length)
  const pausedCount = computed(() => filteredRooms.value.filter((r) => !r.enabled).length)

  const previewStatusText = computed(() => {
    const p = preview.value
    if (!p) return ''
    if (p.is_live) return '直播中'
    if (p.room_status === 'offline') return '未开播'
    return '状态暂时无法确认'
  })

  const previewDotClass = computed(() => {
    const p = preview.value
    if (!p) return 'bg-g-400'
    if (p.is_live) return 'bg-success'
    if (p.room_status === 'offline') return 'bg-g-400'
    return 'bg-warning'
  })

  /**
   * 状态语义（常驻 WebSocket 架构下四档）：
   *   录制中 —— 已开播并在记录弹幕/礼物
   *   监控中 —— WebSocket 已连上，正在盯着这个房间（连上就算监控中）
   *   连接中 —— 已启用但还没连上
   *   已暂停 —— 用户主动暂停
   * 注意：代理确认开播需要时间（内部每 12 秒拍一次），这段时间显示"监控中"是正确的 ——
   * 连接本身就是在盯着房间，开始记录即变"录制中"。
   */
  function statusText(row: Room) {
    if (row.recording) return '录制中'
    if (!row.enabled) return '已暂停'
    if (row.connected) return '监控中'
    return '连接中'
  }

  function dotClass(row: Room) {
    if (row.recording) return 'bg-theme'
    if (!row.enabled) return 'bg-g-400'
    if (row.connected) return 'bg-success'
    return 'bg-warning'
  }

  /**
   * 主播名是否还没解析出来（配置里已添加，但 streamers 表还没有记录）。
   *
   * 注意：离线房间拿不到主播资料时，这个名字可能长时间解析不出来，所以界面
   * 不能只显示"解析中..." —— 那样根本认不出是哪个房间。这里照常显示房间号，
   * 只用浅色斜体 + 悬浮提示表达"名字还没出来"，保证卡片始终可辨认。
   */
  function isNamePending(row: Room) {
    return Boolean(row.pending) || !row.name || row.name === row.room_id
  }

  function displayName(row: Room) {
    return row.name || row.room_id
  }

  function avatarLetter(row: Room) {
    return (row.name || row.room_id)?.[0] || ''
  }

  function goSessions(row: Room) {
    router.push({ path: '/douyin/sessions', query: { hostId: row.room_id } })
  }

  /**
   * 拉取房间列表并**合并**进现有数据：
   * 复用已有对象的引用（配合 :key="row.room_id"），卡片不会被整体重建 —— 不闪烁、不重排。
   *
   * 轮询失败时不再弹 toast（那是每 10 秒一次的刷屏），改为记录原因、
   * 由页面上的错误条统一展示（P0-3/P0-4）。
   *
   * 请求序号 guard：这个函数有三个并发来源（10 秒轮询、visibilitychange、onActivated），
   * 没有序号时"慢的那个响应最后到达"会把新状态覆盖成旧的（search 页早就用了同样的招）。
   */
  let refreshSeq = 0
  async function refresh() {
    const seq = ++refreshSeq
    const isFirst = !rooms.value.length
    if (isFirst) loading.value = true
    try {
      const incoming = await fetchRooms()
      if (seq !== refreshSeq) return // 已经有更新的请求发出，丢弃这次结果
      const prev = new Map(rooms.value.map((r) => [String(r.room_id), r]))
      const merged: Room[] = incoming.map((n) => {
        const old = prev.get(String(n.room_id))
        if (!old) return n
        Object.assign(old, n)
        return old
      })
      rooms.value = merged
      queryError.value = ''
    } catch (e) {
      if (seq !== refreshSeq) return
      queryError.value = apiErrorMessage(e, '房间列表加载失败')
    } finally {
      if (seq === refreshSeq) loading.value = false
    }
  }

  /**
   * 只在页面真正可见时轮询：
   * 切到别的页签、或浏览器标签页被隐藏时都不发请求（旧版就是这个策略，省资源）
   */
  function isPageActive() {
    return route.name === 'DouyinRooms' && document.visibilityState === 'visible'
  }

  function pollTick() {
    if (!isPageActive()) return
    refresh()
  }

  /**
   * 搜索框现在是**本地过滤**（见 filteredRooms），不再跳转。
   * 保留 Esc / 清空即恢复全量。
   */
  function clearSearch() {
    search.value = ''
  }

  function openAdd() {
    showAdd.value = true
    preview.value = null
    newRoomId.value = ''
    newRoomName.value = ''
  }

  function closeAdd() {
    showAdd.value = false
    preview.value = null
    newRoomId.value = ''
    newRoomName.value = ''
  }

  /** 第一步：查询房间信息让用户确认（无副作用，不写入任何东西） */
  async function doLookup() {
    const id = newRoomId.value.trim()
    if (!id) return
    looking.value = true
    try {
      preview.value = await lookupRoom(id)
    } catch {
      // 查询失败不阻断流程：允许直接添加，主播名交给后端自己解析
      ElMessage.warning('查询房间信息失败，可直接确认添加')
      preview.value = {
        ok: true,
        room_id: id,
        nickname: '',
        avatar: '',
        room_title: '',
        is_live: false,
        room_status: 'unknown',
        has_room: false,
        already_monitored: false,
        name_source: 'none',
      }
    } finally {
      looking.value = false
    }
  }

  /** 第二步：确认后真正添加 */
  async function add() {
    const id = newRoomId.value.trim()
    if (!id) return
    // 主播名：用户填了就用用户填的；没填就用预览已经查到的那一个。
    // 头像直接用预览查到的 —— 这样添加后卡片立刻就有头像和名字。
    const name = newRoomName.value.trim() || preview.value?.nickname || ''
    const avatar = preview.value?.avatar || ''
    // 先关弹窗：用户已经点了「确认添加」，界面要立刻响应。
    // （之前失败时 addRoom 抛异常，closeAdd() 不会执行 → 弹窗卡住、又看不到原因）
    closeAdd()
    adding.value = true
    try {
      await addRoom(id, name, avatar)
      ElMessage.success('添加成功')
    } catch (e: unknown) {
      // 常见失败：房间已在监控中（409）、房间号格式不合法（400）、worker 未运行（503）
      ElMessage.error(apiErrorMessage(e, '添加失败'))
    } finally {
      adding.value = false
      // 无论成功失败都刷新：若该房间其实已在监控中，列表里能直接看到它
      await refresh()
    }
  }

  async function pause(row: Room) {
    const recording = row.recording
    const html = recording
      ? '该房间<b>正在录制</b>，暂停会立即结束当前场次，并停止记录弹幕 / 礼物 / 进场。'
        + '<br><br>恢复后需要等抓取代理重新确认开播（实测约 1 分钟），这段时间的数据不会记录。'
        + '<br><br>历史数据不会被删除。'
      : '暂停后将停止监控该房间。<br><br>历史数据会保留，随时可以恢复监控。'
    try {
      await ElMessageBox.confirm(html, recording ? '暂停正在录制的房间？' : '确认暂停监控', {
        confirmButtonText: '暂停监控',
        cancelButtonText: '取消',
        type: recording ? 'warning' : 'info',
        dangerouslyUseHTMLString: true,
      })
    } catch {
      return // 用户取消
    }
    try {
      const r = await pauseRoom(row.room_id)
      if (r && (r as { ok?: boolean }).ok === false) {
        ElMessage.error((r as { error?: string }).error || '暂停失败')
        return
      }
      ElMessage.success('已暂停')
      refresh()
    } catch (e: unknown) {
      ElMessage.error(apiErrorMessage(e, '暂停失败'))
    }
  }

  async function resume(row: Room) {
    try {
      const r = await resumeRoom(row.room_id)
      if (r && (r as { ok?: boolean }).ok === false) {
        ElMessage.error((r as { error?: string }).error || '恢复失败')
        return
      }
      ElMessage.success('已恢复')
      refresh()
    } catch (e: unknown) {
      ElMessage.error(apiErrorMessage(e, '恢复失败'))
    }
  }

  /**
   * 移除房间。
   *
   * 原来只有一条路：确认后**必定连历史数据一起删**（api 层硬编码 delete_data: true）。
   * 删除不可逆，而"仅停止监控"随时可以再添加回来 —— 两者风险差很远，
   * 不该被合并成一个按钮。所以本页弹窗提供两个明确的动作：
   *   1) 仅停止监控（保留历史数据）
   *   2) 删除房间和历史数据（红的、需要再确认一次）
   * 「取消」永远是安全的：什么都不做。
   */
  const removeVisible = ref(false)
  const removeTarget = ref<Room | null>(null)
  /** 删除历史数据的二次确认（在同一个弹窗里勾选，不再叠一层 confirm） */
  const confirmDeleteData = ref(false)

  function openRemove(row: Room) {
    removeTarget.value = row
    confirmDeleteData.value = false
    removeVisible.value = true
  }

  function closeRemove() {
    removeVisible.value = false
    removeTarget.value = null
    confirmDeleteData.value = false
  }

  function onRemoveClosed() {
    removeTarget.value = null
    confirmDeleteData.value = false
  }

  /** 仅停止监控：保留全部历史数据 */
  async function removeKeepData() {
    const row = removeTarget.value
    if (!row) return
    closeRemove()
    await doRemove(row, false)
  }

  /**
   * 危险路径：删除房间并连同全部历史数据。
   * 确认在弹窗内完成（勾选框 + 按钮禁用），所以这里直接执行，不再弹第二层。
   */
  async function removeWithData() {
    const row = removeTarget.value
    if (!row) return
    if (row.session_count && !confirmDeleteData.value) return
    closeRemove()
    await doRemove(row, true)
  }

  async function doRemove(row: Room, deleteData: boolean) {
    try {
      const r = await removeRoom(row.room_id, deleteData)
      if (r && (r as { ok?: boolean }).ok === false) {
        ElMessage.error((r as { error?: string }).error || '移除失败')
        return
      }
      ElMessage.success(deleteData ? '已删除房间及历史数据' : '已停止监控（历史数据已保留）')
      refresh()
    } catch (e: unknown) {
      ElMessage.error(apiErrorMessage(e, '移除失败'))
    }
  }

  let timer: number | undefined
  let onVisibility: (() => void) | undefined

  function startPolling() {
    stopPolling()
    timer = window.setInterval(pollTick, 10000)
  }

  function stopPolling() {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  onMounted(() => {
    refresh()
    startPolling()
    // 浏览器标签页切回来时立即补一次刷新
    onVisibility = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    document.addEventListener('visibilitychange', onVisibility)
  })

  // keep-alive 场景：切回本页时刷新并恢复轮询，切走时停掉。
  // 首次挂载时 mounted 与 activated 都会触发，所以用 activatedOnce 跳过重复刷新
  // —— 否则首屏 /api/rooms 会连发两次（UI-AUDIT P2-29）
  let activatedOnce = false
  onActivated(() => {
    if (!activatedOnce) {
      activatedOnce = true
      return
    }
    refresh()
    startPolling()
  })

  onDeactivated(() => stopPolling())

  onUnmounted(() => {
    stopPolling()
    if (onVisibility) document.removeEventListener('visibilitychange', onVisibility)
  })
</script>

<style>
  /*
   * 弹窗内边距**不再覆盖**（原来这里是 --el-dialog-padding-primary: 0 + body padding: 0）。
   *
   * 那两条是为"自绘头部 + 自绘关闭按钮"服务的；换成 Element 标准 header + X 之后，
   * 它们会造成真实的重叠：实测 header 被压成 24px 高，而标准 X 是 48px，
   * 于是 X 有 24px 压进 body（点 X 被 body 里的 label 挡住，Playwright 报
   * "subtree intercepts pointer events" —— 这既是自动化报错，也是用户点不中的真问题）。
   * 现在交给 Element 默认内边距，与详情页两个弹窗保持一致。
   */
</style>

<style scoped>
  /*
   * 房间卡片：整张卡可点，进房间场次。
   *
   * 原来写的是 `transition-all duration-300 hover:shadow-lg hover:-translate-y-0.5`：
   *   - transition-all 会连带过渡一堆属性（含触发布局的），鼠标划过就掉帧
   *   - 300ms 偏慢，且用内置 ease，悬停会"飘"一下才到位
   * 现在只过渡阴影/位移/描边（都是合成器友好的），并用统一的动效 token。
   */
  .room-card {
    transition:
      box-shadow var(--dy-dur-base) var(--dy-ease-out),
      transform var(--dy-dur-base) var(--dy-ease-out),
      border-color var(--dy-dur-fast) ease;
  }

  /*
   * 卡片进场：一次淡入 + 轻微上移，逐张错开 40ms。
   * 6 张卡同时"啪"地出现会显得机械；错开一点点就有层次感。
   * 只做 opacity/transform（GPU），并且只跑一次，不阻塞交互。
   *
   * 注意：延迟用**行内 style 按索引**设置（见模板 :style），不要用 :nth-child ——
   * 每张卡都是各自 ElCol 里的唯一子元素，nth-child 永远命中第 1 个，
   * 结果是所有卡片延迟都是 0ms（这个坑已经踩过一次）。
   */
  /*
   * 注意：这里**不能**再叫 `dy-card-in` —— 全局 douyin-motion.scss 里已有同名 keyframes，
   * 本地重定义会覆盖它，而两处值不同（本地 6px/both，全局 8px/backwards），
   * 改一处忘另一处就漂移。改名独立 + 值与全局对齐。
   */
  .room-card {
    animation: dy-room-card-in var(--dy-dur-slow) var(--dy-ease-out) backwards;
  }

  @keyframes dy-room-card-in {
    from {
      opacity: 0;
    }
  }

  /* 悬停/按下只在真指针设备上启用：触屏点按会误触发 hover，
     表现成"点一下卡片先浮起来再跳走"。 */
  @media (hover: hover) and (pointer: fine) {
    .room-card:hover {
      transform: translateY(-2px);
      box-shadow: 0 10px 24px -10px rgb(0 0 0 / 16%);
      border-color: color-mix(in srgb, var(--theme-color) 28%, transparent);
    }
  }

  .room-card:active {
    transform: scale(0.995);
  }

  .room-card:focus-visible {
    outline: none;
    /* !important 不能省：模板在 border-mode 下给 .art-card 写死了
       box-shadow: none !important，不加会被整个压掉（实测焦点环为 none）。 */
    box-shadow:
      0 0 0 2px var(--dy-focus-ring),
      0 0 0 4px var(--theme-color) !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .room-card {
      animation: none;
    }

    .room-card:hover,
    .room-card:active {
      transform: none;
    }
  }

  /*
   * 工具条输入框：只保留"灰底 + 无描边 + 聚焦描边"这套观感。
   *
   * 原来这里还写了 `border-radius: 10px` 并把按钮也改成 10px，
   * 结果是房间管理的按钮圆角 10px、状态监控/信息查询/场次列表都是 element-plus 默认 6px ——
   * 同类主操作两种圆角（审计 P2-9）。全局口径见 assets/styles/custom/douyin-toolbar.scss，
   * 那里明确是"回到官方默认 6px"，所以这里删掉覆盖，跟随全局。
   */
  :deep(.room-toolbar .el-input__wrapper) {
    background: var(--art-gray-100);
    box-shadow: none;
    transition: box-shadow var(--dy-dur-fast) ease;
  }

  :deep(.room-toolbar .el-input__wrapper:hover) {
    box-shadow: 0 0 0 1px var(--art-gray-400) inset;
  }

  :deep(.room-toolbar .el-input__wrapper.is-focus) {
    box-shadow: 0 0 0 1px var(--theme-color) inset;
  }

  /*
   * 「删除历史数据」这个勾选框里是一整段长文案（约 30 字）。
   * Element 的 .el-checkbox 默认 white-space: nowrap —— 桌面 440px 弹窗勉强卡在边缘，
   * 移动端弹窗被压成 calc(100% - 24px) 后文字直接顶出红色框右边界（用户实测）。
   * 只放开这一个框：撑满宽度 + 允许换行，勾选框与第一行对齐。
   * min-width: 0 不能少 —— flex 子项默认按内容宽度算，不加照样不换行。
   */
  :deep(.remove-data-check) {
    display: flex;
    align-items: flex-start;
    height: auto;
    white-space: normal;
  }

  :deep(.remove-data-check .el-checkbox__label) {
    flex: 1;
    min-width: 0;
    white-space: normal;
    word-break: break-word;
    line-height: 1.5;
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
  }
</style>
