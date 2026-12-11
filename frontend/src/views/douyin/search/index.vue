<!-- 信息查询（原「匿名查询」）—— 按总览页卡片风格重做 -->
<template>
  <!-- art-full-height：由 useLayoutHeight 写入 --art-full-height（内容区剩余高度），
       配合 flex column 让下面的引导卡用 flex-1 吃掉剩余空间，
       不再靠 100dvh - 220px 硬算（估小了溢出一点、估大了留白）。 -->
  <div class="douyin-page dy-stagger art-full-height">
    <!-- 顶部工具条 -->
    <div
      class="art-card dy-toolbar mb-5 shrink-0 flex items-center justify-between gap-4 flex-wrap"
    >
      <!--
        左侧标题块：标题 + 结果汇总（「N 个匹配用户」+ ⓘ）同一行。
        汇总原来有「匹配用户 / 参与场次 / 累计钻石」三段、且独占一整行（basis-full）——
        那是为了修"数字变长把右侧控件组挤到第二行"的抖动。现在用户只需要人数，
        删掉后两个指标后这行只有约 120px，放回标题右侧也不会和右侧控件组抢宽度。
        实测三态（未查询 / 查询中 / 有结果）工具条高度与右侧控件组 y 完全一致。
        数字仍用等宽数位（.dy-count）：位数变化时视觉重量不变。
        注意左侧块保持 basis auto，**不能**改成 flex-1/basis-0。
      -->
      <div class="flex items-center gap-3 min-w-0">
        <div class="size-9 rounded-lg flex-cc bg-theme/10 shrink-0">
          <ArtSvgIcon icon="ri:user-search-line" class="text-base text-theme" />
        </div>
        <div class="flex items-center gap-2 min-w-0">
          <div class="dy-toolbar-title shrink-0">信息查询</div>
          <!--
            全页唯一一处结果汇总。加载中/失败不残留上一轮的数字，分别显示「查询中…」「查询失败」。
            口径说明 + 明细都收在 ⓘ 里（toolbarTip）。
          -->
          <span
            class="dy-toolbar-summary flex items-center gap-1.5 min-w-0 whitespace-nowrap text-xs text-g-500"
          >
            <span class="text-g-400" aria-hidden="true">·</span>
            <span v-if="loading">查询中…</span>
            <span v-else-if="queryError" class="text-danger">查询失败</span>
            <template v-else>
              <span class="inline-flex items-baseline gap-1 shrink-0">
                <b class="dy-count text-g-900">{{ searched ? resultTotal : 0 }}</b
                >个匹配用户
              </span>
              <!-- 原来口径挂在 title 上、明细在结果区另一个 ⓘ，现在合到这一个 -->
              <el-tooltip placement="top" :show-after="100">
                <span
                  class="inline-flex items-center justify-center size-5 shrink-0 rounded-full c-p hover:bg-g-100/70"
                  role="img"
                  aria-label="查询结果说明"
                >
                  <ArtSvgIcon icon="ri:information-line" class="text-sm text-g-400" />
                </span>
                <template #content>
                  <div class="max-w-[320px] leading-relaxed">{{ toolbarTip }}</div>
                </template>
              </el-tooltip>
            </template>
          </span>
        </div>
      </div>

      <div class="dy-toolbar-actions">
        <!--
          查询范围：默认「全部直播间」；选中某个直播间时把 streamer_id 传给后端，
          SQL 只扫该直播间的场次，命中的用户变少 → 抖音接口补全调用量同步下降。
        -->
        <el-select
          v-model="scopeId"
          clearable
          filterable
          placeholder="全部直播间"
          style="width: 140px"
          popper-class="dy-select-popper"
          @change="onScopeChanged"
        >
          <el-option label="全部直播间" value="" />
          <el-option v-for="s in scopeOptions" :key="s.id" :label="s.name" :value="s.id" />
        </el-select>
        <!--
          场次范围：与「直播间」配合缩小范围 —— **必须先选直播间**才有场次可选
          （未选时禁用；实测搜「神秘人」库里命中 2,266 人，靠关键词本身无法收敛）。
        -->
        <el-select
          v-model="sessionId"
          clearable
          filterable
          :disabled="!scopeId"
          :placeholder="scopeId ? '全部场次' : '请先选择直播间'"
          style="width: 200px"
          popper-class="dy-select-popper"
          :loading="sessionLoading"
          @change="onSessionChanged"
        >
          <el-option
            v-for="s in sessionOptions"
            :key="s.id"
            :label="sessionLabel(s)"
            :value="s.id"
          />
        </el-select>
        <!--
          宽度 240px：placeholder「输入昵称关键词，回车查询」实测需要 234px 的**输入区**宽度
          （文本 168 + 放大镜前缀 22 + 清除后缀 22 + 内外边距 22），
          而 el-input 的装饰会吃掉 66px，所以外层至少要 234px。
          原来写 200px（输入区只剩 134px）→ 文案在「回车」处被截断（用户反馈）。
          窄屏不受影响：≤800px 时 douyin-mobile.scss 会把工具条控件统一拉成整行 100%。
        -->
        <el-input
          v-model="query"
          placeholder="输入昵称或抖音号，回车查询"
          style="width: 240px"
          clearable
          @keyup.enter="onQueryEnter"
          @clear="onQueryClear"
        >
          <template #prefix>
            <ArtSvgIcon icon="ri:search-line" class="text-g-400" />
          </template>
        </el-input>
        <!-- 固定宽度：`loading` 会插入转圈图标，不固定就会在点击后变宽（用户反馈） -->
        <el-button
          type="primary"
          :loading="loading"
          style="width: 88px"
          class="shrink-0"
          @click="doSearch"
        >
          <ArtSvgIcon v-if="!loading" icon="ri:search-line" class="mr-1" />
          查询
        </el-button>
      </div>
    </div>

    <!--
      首次进入的引导。
      用户前后反馈过两次"难看"：
        第一版：卡片 620px 高而内容只占 350px（上下空一大片），两栏是"标签 + 裸内容"，
                关键词还被 JS 硬切成「萱萱🍋🍋🟩…」（emoji 切在中间）；
        第二版（把两块装进灰面板）仍然不好看 —— 两个带边框的盒子套在大卡片里，
                内容横向铺满 1400px，稀疏内容被拉得很散，整体像一张说明文档。
      本版：**居中窄列的空状态**（大图标 + 标题 + 说明 + 药丸标签），是这类页面最稳的做法：
        · 内容集中在 max-width 560px 的居中列里，不再横铺整屏；
        · 「怎么用」三步压成一行短提示（信息不丢，但不再占半屏文字）；
        · ⓘ 里只有结果口径说明，不含操作流程，所以这行提示必须保留。
      数据与文案都来自真实来源（真实主播名 + 真实可查范围），不放装饰性插画。
    -->
    <div v-if="!searched" class="art-card dy-search-guide dy-search-fill p-5">
      <div class="dy-search-guide__hero">
        <div class="dy-search-guide__icon">
          <ArtSvgIcon icon="ri:user-search-line" />
        </div>
        <h4 class="dy-search-guide__title">开始查询</h4>
        <p class="dy-search-guide__desc">
          支持昵称模糊匹配、抖音号精确匹配，数据来自本库的弹幕、礼物与进场记录
        </p>

        <div class="dy-search-guide__chips">
          <button
            v-for="kw in hotKeywords"
            :key="kw"
            class="dy-search-guide__chip dy-pressable"
            :title="kw"
            @click="quickSearch(kw)"
          >
            {{ kw }}
          </button>
        </div>

        <p class="dy-search-guide__hint">
          点标签直接查询，也可以输入关键词后回车；结果里点头像或昵称可进入用户画像
        </p>
        <p class="dy-search-guide__hint">
          查询会调用抖音接口补全用户资料，人数较多时会分批请求，请稍候
        </p>
      </div>

      <!--
        真实可查范围（来自已加载的主播/场次数据，不是写死的文案）。
        **必须始终渲染**：原来是 v-if="scopeOptions.length"，scopeOptions 是异步拉的，
        从无到有会让这张卡多出一行 + 一条分隔线，引导卡是 flex-1 撑满的 ——
        内容一变高，整块立刻重排，就是用户看到的「刚进入时抖一下」。
        现在先占位（visibility: hidden 保留布局），数据到了只切可见性。
      -->
      <div
        class="dy-search-guide__foot"
        :style="{ visibility: scopeOptions.length ? 'visible' : 'hidden' }"
      >
        可查范围：{{ scopeOptions.length }} 个直播间 · {{ scopeSessionTotal }} 场直播
      </div>
    </div>

    <!--
      非结果态的容器：空结果 / 失败 / 首次加载都走这里。
      这些状态下的卡片是 .dy-search-fill（flex:1 撑满），但 flex:1 只在 flex 父级里生效；
      原来这层是裸 div，卡片的 flex:1 直接失效，只剩 min-height:320px ——
      于是空结果卡只占上半屏、下面一片空白（用户截图反馈的那个）。
      有结果时这个类不加，保持原来的文档流滚动，不动结果区的行为。
    -->
    <div v-else :class="{ 'dy-search-stage': !sortedUsers.length }">
      <!--
        加载态不再用 v-loading 大面积遮罩：
        那会在结果区盖一块白板（用户反馈"遮罩下有大片矩形空白，不是无感"）。
        改成——首次查询显示与卡片同形的骨架屏；已有结果时保留旧结果并轻微变淡，
        由工具条上的「查询中…」提示进度，视觉上几乎没有跳变。
      -->
      <!--
        骨架必须和真实结果卡用同一套栅格：真实是 ElCol :sm=24 :md=12 :lg=12（断点 1200），
        原来这里是 Tailwind `xl:grid-cols-2`（断点 1280）—— 1200~1280px 之间
        真实已经是两列、骨架还是一列，卡片宽度差一倍。
      -->
      <ElRow v-if="loading && !sortedUsers.length" :gutter="20">
        <ElCol v-for="i in 4" :key="i" :sm="24" :md="12" :lg="12" class="mb-5">
          <div class="art-card px-5 py-5 min-h-[300px]">
            <div class="flex items-center gap-4">
              <el-skeleton-item variant="circle" style="width: 56px; height: 56px" />
              <div class="flex-1 min-w-0">
                <el-skeleton-item variant="h3" style="width: 40%" />
                <el-skeleton-item variant="text" style="width: 70%; margin-top: 8px" />
              </div>
            </div>
            <el-skeleton :rows="3" animated class="mt-4" />
          </div>
        </ElCol>
      </ElRow>

      <!--
        失败：与「没有结果」明确区分（P0-3）。
        同样占满内容区（.dy-search-fill）—— 引导态 / 失败态 / 空结果态三种非结果状态高度一致，
        不会出现"一种占满屏、另一种只有一小条"的情况。
        QueryErrorState 用在自己内部是紧凑卡片（其它页也用它），这里只在本页加类，不影响别处。
      -->
      <QueryErrorState
        v-else-if="!loading && queryError"
        class="dy-search-fill"
        :message="queryError"
        :retrying="loading"
        @retry="doSearch"
      />

      <!-- 空结果：只有查询真的成功且确实没人时才显示 -->
      <!--
        占满内容区（.dy-search-fill）：原来只是一条矮卡片，和「开始查询」引导态观感不一致
        （用户反馈"没有匹配的这个窗口没有占满全屏"）。图例尺寸同步放大到 96，撑得住整块高度。
      -->
      <div v-else-if="!loading && !sortedUsers.length" class="art-card dy-search-fill p-5">
        <el-empty :image-size="96">
          <template #description>
            <p class="dy-search-empty__title">没有匹配「{{ lastQuery }}」的用户</p>
            <p class="dy-search-empty__hint">
              换一个关键词，或先在右上角选一个直播间 / 场次缩小范围再查
            </p>
          </template>
        </el-empty>
      </div>

      <!-- 结果卡片（重新查询时保留上一批并轻微变淡，避免"整块白板一闪"） -->
      <template v-else>
        <!--
          结果区不再有汇总行：「多少人有匹配 / 列出前几个」都在上方工具条那一行里，
          明细在它的 ⓘ 里（原来这里单独一行 + 另一个 ⓘ，同一条信息出现两次）。
        -->
        <ElRow
          :key="`${lastQuery}|${lastScope}|${resultTotal}|${returnedCount}`"
          :gutter="20"
          class="dy-fade-in"
          :class="
            loading
              ? 'opacity-60 transition-opacity duration-200'
              : 'transition-opacity duration-200'
          "
        >
          <ElCol
            v-for="u in sortedUsers"
            :key="u.sec_uid || u.nickname"
            :sm="24"
            :md="12"
            :lg="12"
            class="mb-5"
          >
            <!--
              间距放在 el-col 上、卡片 h-full 撑满列高：同一行里内容行数不同的卡片才不会高低不齐。
              卡片本身是纵向 flex，底部「最近参与」用 mt-auto 贴底 ——
              否则同一行里内容多的那张卡片分隔线在底部、内容少的悬在中间，两条线错开很扎眼。
            -->
            <!--
              卡片内部留白（用户反馈"卡片内容太挤"）：
              实测卡片 320px 高里叠了 6 个区块（身份 3 行 + 三个统计格 + 弹幕/礼物 2 行 + 最近参与），
              而上下内边距只有 16px、块间距 12-16px —— 不缺信息，缺的是呼吸。
              下面把上下内边距提到 20px、主要块间距提到 20px（区块之间 16px）。
            -->
            <div class="dy-user-card art-card relative px-5 py-5 h-full flex flex-col">
              <!--
                头部：头像 / 名字 / ID 标签 / 画像按钮。
                下面那行（归属地 + 曾用名）是**卡片级整行** —— 放在这个 flex 之外，
                才能从卡片左边缘铺到右边缘（之前被关在"头像右边那一列"里，最宽 157px）。
              -->
              <div class="flex items-start gap-3.5">
                <el-avatar :size="56" :src="u.avatar" class="shrink-0">
                  {{ (u.nickname || '?')[0] }}
                </el-avatar>
                <div class="flex-1 min-w-0">
                  <div class="flex flex-col items-start gap-1">
                    <span class="text-base font-medium text-g-900 truncate leading-snug max-w-full">
                      {{ u.nickname || '未知用户' }}
                    </span>
                    <!-- ID = 抖音号（user_display_id）；接口没返回时用 -- 占位，位置固定不跳动 -->
                    <el-tag size="small" effect="plain" class="shrink-0 tabular-nums">
                      ID {{ u.unique_id || u.user_display_id || '--' }}
                    </el-tag>
                  </div>
                </div>
                <el-button
                  v-if="u.sec_uid"
                  size="small"
                  type="primary"
                  class="shrink-0"
                  @click="router.push(`/douyin/profile/${u.sec_uid}`)"
                >
                  画像
                </el-button>
              </div>

              <!-- 卡片级整行：左「归属地」，右「曾用名」入口 -->
              <div
                class="flex items-center justify-between gap-2 mt-2 w-full text-xs text-g-500 leading-5"
              >
                <span
                  class="flex items-center gap-1 min-w-0 px-2 py-[3px] overflow-hidden bg-g-100"
                  style="border-radius: calc(var(--custom-radius) / 2 + 2px)"
                >
                  <ArtSvgIcon icon="ri:map-pin-line" class="text-g-400 shrink-0" />
                  <span class="truncate">{{ u.ip_location || '--' }}</span>
                  <span v-if="u.user_gender" class="shrink-0"
                    >· {{ u.user_gender === 1 ? '男' : '女' }}</span
                  >
                  <span v-if="u.session_count" class="shrink-0">· {{ u.session_count }} 场</span>
                  <span v-if="u.matched_last_time" class="shrink-0"
                    >· {{ fmtDate(u.matched_last_time) }}</span
                  >
                  <span v-if="u.is_private" class="text-warning shrink-0">· 私密</span>
                  <span v-if="!u.sec_uid" class="text-g-400 shrink-0">无标识</span>
                </span>
                <div
                  class="flex items-center justify-end px-2 py-[3px] min-w-0 bg-g-100 shrink-0"
                  style="border-radius: calc(var(--custom-radius) / 2 + 2px)"
                >
                  <el-popover
                    placement="top"
                    :width="280"
                    trigger="click"
                    popper-class="dy-alias-pop"
                  >
                    <template #reference>
                      <button
                        class="inline-flex items-center gap-0.5 text-[11px] leading-5 text-theme"
                      >
                        <ArtSvgIcon icon="ri:history-line" class="text-[12px]" />
                        曾用名 {{ aliasNames(u).length }} 个
                        <ArtSvgIcon icon="ri:arrow-right-s-line" class="text-[12px]" />
                      </button>
                    </template>
                    <div class="text-xs text-g-500 mb-2">库内出现过的名字（不含游客/匿名名）：</div>
                    <div class="max-h-[240px] overflow-auto flex flex-wrap gap-1.5">
                      <el-tag
                        v-for="n in aliasNames(u)"
                        :key="n"
                        size="small"
                        effect="plain"
                        type="info"
                        style="white-space: nowrap"
                      >
                        {{ n }}
                      </el-tag>
                    </div>
                    <template v-if="tempAliases(u).length">
                      <div class="text-xs text-g-500 mt-3 mb-2"
                        >另有 {{ tempAliases(u).length }} 个游客/匿名名：</div
                      >
                      <div class="max-h-[160px] overflow-auto flex flex-wrap gap-1.5">
                        <el-tag
                          v-for="a in tempAliases(u)"
                          :key="a.nickname"
                          size="small"
                          effect="plain"
                        >
                          {{ a.nickname }}
                        </el-tag>
                      </div>
                    </template>
                  </el-popover>
                </div>
              </div>

              <!-- 仅进场用户：三个空格子降噪成一行（占结果的大多数，满屏虚线格最扎眼） -->
              <div
                v-if="isEntryOnly(u)"
                class="mt-5 pt-4 border-t border-g-100/80 flex items-center gap-3 flex-wrap text-sm"
              >
                <span class="inline-flex items-center gap-1.5 text-g-500">
                  <ArtSvgIcon icon="ri:door-open-line" class="text-g-400" />
                  仅进场
                </span>
                <span class="text-g-600">
                  参与 <b class="text-g-900 font-medium">{{ u.sessions?.length || 0 }}</b> 场
                </span>
                <span class="text-g-400 text-xs">
                  没有弹幕与送礼<template v-if="!hasSessions(u)">
                    （查询只取最近 200 条匹配记录）</template
                  >
                </span>
              </div>

              <template v-else>
                <!-- 统计格：跟总览页一致（标签在上、数字在下、图标右上角） -->
                <!--
                  窄屏(≤767)改 2 列：3 列时每格只有 ~100px，右上角图标会压住标签、
                  金额也会被截成「1252.26...」（用户截图）。2 列后每格 ~150px，
                  第三格（弹幕数）跨两列，和画像页 5 格的排法一致。
                -->
                <div class="grid grid-cols-3 max-md:grid-cols-2 gap-3 mt-5">
                  <div class="dy-stat-tile relative px-4 py-3.5 border border-g-300/85 rounded-xl">
                    <div class="flex items-center justify-between gap-2">
                      <span class="min-w-0 truncate text-xs text-g-500">参与场次</span>
                      <span class="size-7 shrink-0 rounded-md flex-cc bg-theme/10">
                        <ArtSvgIcon icon="ri:live-line" class="text-xs text-theme" />
                      </span>
                    </div>
                    <div
                      class="mt-2 text-xl font-medium leading-none whitespace-nowrap tabular-nums truncate max-md:text-lg"
                      :class="hasSessions(u) ? 'text-g-900' : 'text-g-400'"
                      :title="hasSessions(u) ? fmtTitle(participatedSessions(u)) : ''"
                    >
                      {{ hasSessions(u) ? fmtNum(participatedSessions(u)) : '—' }}
                    </div>
                  </div>
                  <div class="dy-stat-tile relative px-4 py-3.5 border border-g-300/85 rounded-xl">
                    <div class="flex items-center justify-between gap-2">
                      <span class="min-w-0 truncate text-xs text-g-500">累计钻石</span>
                      <span class="size-7 shrink-0 rounded-md flex-cc bg-theme/10">
                        <ArtSvgIcon icon="ri:diamond-line" class="text-xs text-theme" />
                      </span>
                    </div>
                    <div
                      class="mt-2 text-xl font-medium leading-none whitespace-nowrap tabular-nums truncate max-md:text-lg"
                      :class="u.total_diamonds ? 'text-theme' : 'text-g-400'"
                      :title="u.total_diamonds ? fmtTitle(u.total_diamonds) : ''"
                    >
                      {{ u.total_diamonds ? fmtNum(u.total_diamonds) : '—' }}
                    </div>
                  </div>
                  <div
                    class="dy-stat-tile relative px-4 py-3.5 border border-g-300/85 rounded-xl max-md:col-span-2"
                  >
                    <div class="flex items-center justify-between gap-2">
                      <span class="min-w-0 truncate text-xs text-g-500">弹幕数</span>
                      <span class="size-7 shrink-0 rounded-md flex-cc bg-theme/10">
                        <ArtSvgIcon icon="ri:chat-3-line" class="text-xs text-theme" />
                      </span>
                    </div>
                    <div
                      class="mt-2 text-xl font-medium leading-none whitespace-nowrap tabular-nums truncate max-md:text-lg"
                      :class="u.danmaku_count ? 'text-g-900' : 'text-g-400'"
                      :title="u.danmaku_count ? fmtTitle(u.danmaku_count) : ''"
                    >
                      {{ u.danmaku_count ? fmtNum(u.danmaku_count) : '—' }}
                    </div>
                  </div>
                </div>
              </template>

              <!--
                最近三条动作：显示这个用户**最近做的三件事**（弹幕/送礼/进场混合、按时间倒序），
                不是"三种动作各一条" —— 后者会把"最近连发三条弹幕、礼物是五天前"显示错。
                数据来自后端 recent（≤3 条）；不足 3 条用占位补齐，保持三行固定高度、卡片等高。
              -->
              <!--
                固定两行：最近一次弹幕 / 最近一次礼物。
                不再有"三条动作"与进场行（进场记录只在画像页的近期行为里，并带上直播间）。
                取值优先用后端 recent（它已按时间倒序且做过连击礼物去重，连击只留 ×N 那条），
                没有 recent 时回退到 latest_danmaku / latest_gift。
              -->
              <div class="flex flex-col gap-2.5 mt-5 pt-4 border-t border-g-100/80">
                <div v-if="latestOf(u, 'danmaku')" class="flex items-center gap-2 text-xs">
                  <span class="px-1.5 py-0.5 rounded-md bg-blue-50 text-blue-500 shrink-0"
                    >弹幕</span
                  >
                  <span
                    class="flex-1 min-w-0 truncate text-g-700"
                    v-html="emojiHtml(latestOf(u, 'danmaku').detail)"
                  ></span>
                  <span class="text-g-400 shrink-0">{{
                    fmtTime(latestOf(u, 'danmaku').time)
                  }}</span>
                </div>
                <div v-else class="flex items-center gap-2 text-xs">
                  <span class="px-1.5 py-0.5 rounded-md bg-blue-50/60 text-blue-400 shrink-0"
                    >弹幕</span
                  >
                  <span class="flex-1 min-w-0 text-g-400">无记录</span>
                </div>

                <div v-if="latestOf(u, 'gift')" class="flex items-center gap-2 text-xs">
                  <span class="px-1.5 py-0.5 rounded-md bg-amber-50 text-amber-600 shrink-0"
                    >礼物</span
                  >
                  <span
                    class="flex-1 min-w-0 truncate text-g-600"
                    v-html="emojiHtml(latestOf(u, 'gift').detail)"
                  ></span>
                  <span class="text-g-400 shrink-0">{{ fmtTime(latestOf(u, 'gift').time) }}</span>
                </div>
                <div v-else class="flex items-center gap-2 text-xs">
                  <span class="px-1.5 py-0.5 rounded-md bg-amber-50/60 text-amber-500 shrink-0"
                    >礼物</span
                  >
                  <span class="flex-1 min-w-0 text-g-400">无记录</span>
                </div>
              </div>

              <!-- 贴底占位：mt-auto 把剩余高度吃掉，底部分隔线上方仍保留固定的 12px 间隙 -->
              <div class="mt-auto" aria-hidden="true"></div>

              <!-- 底部：参与场次入口（恒定渲染、强制单行：只放最近 1 场，多的用"还有 N 场"，
                   否则长主播名会把这一行折成两行、卡片高度又不一致） -->
              <div
                class="flex items-center gap-2 mt-4 pt-4 border-t border-g-100/80 text-xs text-g-600 min-w-0"
              >
                <ArtSvgIcon icon="ri:time-line" class="text-g-400 shrink-0" />
                <span class="shrink-0">最近参与</span>
                <template v-if="u.sessions?.length">
                  <button
                    class="dy-pressable px-2 h-6 rounded-md bg-g-100/70 text-g-700 hover:bg-theme/10 hover:text-theme truncate max-w-[220px]"
                    @click="router.push(`/douyin/detail/${u.sessions[0].id}`)"
                  >
                    {{ u.sessions[0].streamer_name || '场次 #' + u.sessions[0].id }} ·
                    {{ fmtSessionTime(u.sessions[0].start_time) }}
                  </button>
                  <span v-if="u.sessions.length > 1" class="text-g-400 shrink-0">
                    还有 {{ u.sessions.length - 1 }} 场
                  </span>
                </template>
                <span v-else class="text-g-400">暂无参与场次</span>
              </div>
            </div>
          </ElCol>
        </ElRow>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
  import { computed, onActivated, onMounted, ref, watch } from 'vue'
  import { useRouter } from 'vue-router'
  import {
    anonymousLookup,
    fetchStreamers,
    fetchSessions,
    type Streamer,
    type Session
  } from '@/api/douyin'
  import { fmtNum, fmtTime, fmtTitle, fmtSessionTime, fmtDate } from '@/utils/format'
  import { emojiHtml } from '@/utils/douyin-emoji'
  import { ElMessage } from 'element-plus'
  import { apiErrorMessage } from '@/utils/douyin-error'

  defineOptions({ name: 'DouyinSearch' })

  const router = useRouter()

  const query = ref('')
  const lastQuery = ref('')
  /** 上一次查询实际使用的范围（展示的是"当时查了什么"，不是当前下拉的值） */
  const lastScope = ref('')
  const results = ref<any[]>([])
  const loading = ref(false)
  const searched = ref(false)
  /** 查询失败的真实原因；非空时显示错误态而不是「没有匹配的用户」（P0-3） */
  const queryError = ref('')
  /**
   * 场次范围（与「直播间」配合缩小范围）。
   * 后端 anonymous-lookup 早就支持 session_id 过滤，这里把它露出来：
   * 搜「神秘人」这类高频词时，库里真实命中 2,266 人，光靠关键词无法收敛。
   */
  const sessionId = ref<number | string>('')
  const sessionOptions = ref<Session[]>([])
  const sessionLoading = ref(false)

  /** 本次查询的真实规模（后端返回，不受"返回条数上限"影响） */
  const resultTotal = ref(0)
  const returnedCount = ref(0)
  const orphanRecords = ref(0)
  /** 库内命中的记录总条数（真实规模，不是本页卡片数） */
  const totalRecords = ref(0)
  const truncated = computed(
    () => returnedCount.value > 0 && resultTotal.value > returnedCount.value
  )

  /**
   * 查询范围（默认全部直播间）。
   * 选中具体直播间时会把 streamer_id 传给后端做 SQL 缩圈 ——
   * 命中用户少了，抖音接口补全的调用量也随之下降。
   */
  const scopeId = ref<number | string>('')
  const scopeOptions = ref<Streamer[]>([])

  async function loadScopeOptions() {
    try {
      const list = await fetchStreamers()
      scopeOptions.value = [...list].sort((a, b) => (b.session_count ?? 0) - (a.session_count ?? 0))
    } catch {
      // 范围下拉是增强能力，拿不到就只剩「全部直播间」，不打断查询
    }
  }

  /**
   * 场次下拉：选了直播间就列该直播间的场次，否则列全部场次（只取最近 300 场，避免下拉过长）。
   *
   * 注意字段名：`/api/hosts/:id/sessions` 返回的是 `started_at`，
   * 而 `/api/sessions` 返回原始行的 `start_time` —— 两种都要兼容，
   * 否则选了直播间之后每项都渲染成「主播名 ·」（时间为空）。
   */
  function sessionTime(s: any): string {
    return String(s?.start_time || s?.started_at || '')
  }

  let sessionSeq = 0

  async function loadSessionOptions() {
    const my = ++sessionSeq
    sessionLoading.value = true
    try {
      // 场次必须先选直播间：未选时清空选项、不发请求（用户要求）
      const scoped = scopeId.value !== '' && scopeId.value != null
      if (!scoped) {
        sessionOptions.value = []
        return
      }
      const list = await fetchSessions(String(scopeId.value))
      if (my !== sessionSeq) return // 连点两个直播间时，丢弃先发的响应
      sessionOptions.value = [...list].sort((a, b) => sessionTime(b).localeCompare(sessionTime(a)))
    } catch {
      // 场次下拉是增强能力，拿不到就只剩「全部场次」，不打断查询
      if (my === sessionSeq) sessionOptions.value = []
    } finally {
      if (my === sessionSeq) sessionLoading.value = false
    }
  }

  /**
   * 筛选条件（直播间 / 场次）变化时**不自动查询** —— 必须点「查询」（用户要求）。
   *
   * 原来的写法是"已经查过就 doSearch()"，副作用有两个：
   *   1. 只是想换个范围，关键词还没输完就发请求；
   *   2. 自动查询会让 searchSeq 自增，正在返回的那次结果被判为"过期"丢弃
   *      （doSearch 里 `if (my !== searchSeq) return`），于是表现为"有时搜不出来"。
   * 现在只清空旧结果，等用户点查询。
   */
  function clearResultForNewFilter() {
    if (!searched.value && !results.value.length) return
    results.value = []
    resetStats()
    searched.value = false
    lastQuery.value = ''
    queryError.value = ''
  }

  async function onScopeChanged() {
    sessionId.value = ''
    await loadSessionOptions()
    clearResultForNewFilter()
  }

  function onSessionChanged() {
    clearResultForNewFilter()
  }

  function sessionLabel(s: any): string {
    return `${s.streamer_name || '未知主播'} · ${sessionTime(s).slice(0, 16)}`
  }

  /** 按 id 取场次的展示名（查询时用；查不到就退化成 #id，不隐藏已选范围） */
  function sessionLabelById(id: string | number): string {
    const s = sessionOptions.value.find((x) => String(x.id) === String(id))
    return s ? sessionLabel(s) : `#${id}`
  }

  onMounted(() => {
    loadScopeOptions()
    loadSessionOptions()
  })

  /**
   * keepAlive 页面：切走再回来时刷新两个下拉（新增/改名的直播间、新场次），
   * 但不动 query / results —— 用户回来的第一诉求是"我的结果还在"。
   * 其余 5 个抖音页也有 onActivated，这里原来漏了。
   */
  onActivated(() => {
    loadScopeOptions()
    loadSessionOptions()
  })

  /**
   * 示例关键词：从**真实的主播名**里取（按场次数排序后的前 4 个）+「神秘人」。
   *
   * 原来是写死的 ['无限','苏江','林语巷','神秘人'] —— 直播间一换这几个词就搜不到东西了，
   * 用户点了会得到空结果（比没有示例更糟：看起来像查询坏了）。
   * 「神秘人」保留：这是匿名用户的昵称前缀，库里一定有。
   */
  const hotKeywords = computed(() => {
    const names = scopeOptions.value
      .map((s) => (s.name || '').trim())
      .filter((n) => n && !n.includes('神秘人'))
      .slice(0, 4)
    return [...names, '神秘人']
  })

  /** 可查范围里的场次总数（真实数据，来自已加载的主播列表） */
  const scopeSessionTotal = computed(() =>
    scopeOptions.value.reduce((sum, s) => sum + (s.session_count ?? 0), 0)
  )

  const users = computed(() => results.value || [])

  /** 「仅进场记录」= 没弹幕没送礼 —— 排序时整体沉底（用户决定：照常展示仅靠后） */
  function isEntryOnly(u: any): boolean {
    return !u.danmaku_count && !u.total_diamonds
  }

  const sortedUsers = computed(() => {
    const num = (v: any) => (typeof v === 'number' ? v : 0)
    // 用后端"取前 limit 个"的同一个键排序（命中记录的最后出现时间）：
    // 原来按 latest_action（全库、且弹幕/送礼优先于进场）重排，会出现
    // "被截掉的人比页面上的人更活跃"，顺序也解释不通。
    const list = [...users.value].sort(
      (a, b) => num(b.matched_last_time) - num(a.matched_last_time)
    )
    // 「仅进场」整体挪到最后（组内相对顺序不变）
    return [...list.filter((u) => !isEntryOnly(u)), ...list.filter(isEntryOnly)]
  })

  /** 结果里「仅进场」的数量（结果头与卡片降噪共用同一口径） */
  const entryCount = computed(
    // 排除"无用户标识"的条目：它们是按昵称聚合的匿名记录组，不是用户实体
    () => users.value.filter((u) => u.sec_uid && isEntryOnly(u)).length
  )

  /** 本次查询的统计全部归零（切换查询/失败时必须调用，否则工具栏挂着上一轮的数字） */
  function resetStats() {
    resultTotal.value = 0
    returnedCount.value = 0
    orphanRecords.value = 0
    totalRecords.value = 0
  }

  /**
   * 请求序号：连续切换直播间/场次会连发多个请求，慢的先发响应可能后到并覆盖新结果，
   * 造成"下拉是新的、卡片是旧的"。每次请求领一个号，回来时对不上就直接丢弃。
   */
  let searchSeq = 0

  /**
   * 信息查询。
   *
   * P0-3 修复点：原来 catch 里直接 `results.value = []` ——
   * 网络失败/后端 500 被渲染成「没有匹配『xxx』的用户」，
   * 与「确实查不到这个人」在界面上**完全一样**，
   * 使用者会以为这个人没送过礼，而真相是这次查询根本没成功。
   * 现在失败单独进入错误态（带重试），空结果只在真的查成功且为空时出现。
   */
  async function doSearch() {
    const q = query.value.trim()
    if (!q) {
      // 空关键词：说一句，而不是静默无反应（禁用态按钮在浅色模式下对比度只有 1.74:1，已回退）
      ElMessage.info('请先输入昵称关键词')
      return
    }
    const my = ++searchSeq
    loading.value = true
    searched.value = true
    lastQuery.value = q
    queryError.value = ''
    // 加载中不展示上一轮的数字（结果头特意做了同样处理，工具栏这里原来漏了）
    resetStats()
    // 记录本次查询的真实范围（展示口径以"当时查的"为准）
    const scoped = scopeId.value !== '' && scopeId.value != null
    const scopeName = scoped
      ? scopeOptions.value.find((s) => String(s.id) === String(scopeId.value))?.name || ''
      : ''
    // 场次参数直接用选中的值：不要依赖 sessionOptions 查得到，
    // 否则下拉重载失败/被 slice 截断时，界面显示"已选场次"但请求其实没带 session_id
    const sess = sessionId.value !== '' && sessionId.value != null ? String(sessionId.value) : ''
    lastScope.value =
      (scoped ? `范围：${scopeName}的直播间` : '范围：全部直播间') +
      (sess ? ` · 场次 ${sessionLabelById(sess)}` : '')
    try {
      const res: any = await anonymousLookup(
        q,
        scoped ? String(scopeId.value) : undefined,
        sess || undefined,
        undefined,
        false
      )
      if (my !== searchSeq) return // 已经有更新的查询发出，丢弃这次的结果
      results.value = res?.users || (Array.isArray(res) ? res : [])
      resultTotal.value = Number(res?.total_users ?? results.value.length)
      returnedCount.value = Number(res?.returned_users ?? res?.returned ?? results.value.length)
      orphanRecords.value = Number(res?.orphan_records || 0)
      totalRecords.value = Number(res?.total_records || 0)
      queryError.value = ''
    } catch (e) {
      if (my !== searchSeq) return
      results.value = []
      resetStats()
      queryError.value = apiErrorMessage(e, '查询失败')
    } finally {
      if (my === searchSeq) loading.value = false
    }
  }

  function quickSearch(kw: string) {
    query.value = kw
    doSearch()
  }

  /**
   * 回车查询：中文输入法用回车"上屏候选词"时也会触发 keyup.enter，
   * 那会拿半成品关键词发一次查询（还白耗一次抖音接口调用）。
   */
  function onQueryEnter(e: KeyboardEvent) {
    if (e.isComposing) return
    doSearch()
  }

  /**
   * 工具条 ⓘ 的内容：「匹配用户」的口径 + 本次查询的明细。
   * 「参与场次 / 累计钻石」两个汇总段已删除，所以提示里不再提这两个指标；
   * 「只显示前 N 个」的说明由 detailTip 负责，这里不重复。
   */
  const toolbarTip = computed(() => `「匹配用户」是库内命中的总人数。${detailTip.value}`)

  /** 本次查询的明细说明（并入工具条 ⓘ 的提示）：原来这些直接铺在页面上，一行两百多字没重点 */
  const detailTip = computed(() => {
    const parts = [`库内命中 ${fmtNum(totalRecords.value)} 条记录`]
    if (truncated.value) {
      parts.push(
        `按命中记录的最后出现时间排序，本次只显示前 ${returnedCount.value} 个 —— 可用上方「直播间 / 场次」缩小范围`
      )
    }
    if (entryCount.value) parts.push(`其中仅进场 ${entryCount.value} 个，排在最后`)
    if (orphanRecords.value) {
      parts.push(
        `另有 ${orphanRecords.value} 条记录没有用户标识` +
          (truncated.value ? '（本次未列出）' : '（单列在最后）')
      )
    }
    return parts.join('；')
  })

  /**
   * 卡片上「最近一次弹幕 / 最近一次礼物」的取值。
   * 优先用后端 `recent`（按时间倒序 + 已做连击礼物去重，连击只保留 ×N 那条），
   * 回退到 latest_danmaku / latest_gift —— 这样连击礼物不会显示成 ×1/×2/×3 三行。
   */
  function latestOf(u: any, type: 'danmaku' | 'gift'): any {
    const hit = (Array.isArray(u?.recent) ? u.recent : []).find((a: any) => a.type === type)
    if (hit) return hit
    return type === 'danmaku' ? u?.latest_danmaku || null : u?.latest_gift || null
  }

  /** 清空输入框：回到"未查询"引导态。
   * 原来只有 clearable 没有 @clear —— 点 ✕ 后卡片和「共 N 个匹配用户」还在、
   * 标签还是旧词，而按回车/点查询毫无反应（doSearch 里 `if (!q) return`）。
   */
  function onQueryClear() {
    searchSeq++ // 作废在途请求，避免清空后旧响应又灌回来
    query.value = ''
    searched.value = false
    results.value = []
    queryError.value = ''
    lastQuery.value = ''
    lastScope.value = ''
    resetStats()
  }

  /**
   * 手工把关键词删到空（不是点 ✕）时同样复位：
   * 实测两种"变空"的路径只会触发其中一种事件，只挂 @clear 会漏掉手动删除。
   */
  watch(query, (v) => {
    if (!String(v).trim() && searched.value) onQueryClear()
  })

  function hasSessions(u: any): boolean {
    return Boolean(u?.sessions?.length)
  }

  /**
   * 参与场次：优先用后端给的 `session_count`（COUNT 查询，与画像页同一口径）。
   *
   * 原来这里用 `u.sessions.length` —— 那个数组来自 collectNameHistory 的
   * **≤5000 行**历史，活跃用户会被截断，于是卡片数字比画像页小一大截
   * （用户反馈的"信息查询卡片参与场次、弹幕数和画像页不一致"）。
   * `sessions` 仍然保留给"最近场次入口"用，只是不再拿它的长度当统计值。
   */
  function participatedSessions(u: any): number {
    const n = Number(u?.session_count)
    return Number.isFinite(n) && n > 0 ? n : (u?.sessions?.length ?? 0)
  }

  /**
   * 库内别名：一个 sec_uid 在库里出现过的**所有名字**（按出现次数降序）。
   *
   * 后端 /api/anonymous-lookup 现在按 sec_uid 做全库聚合，返回 `nickname_stats`；
   * 一个人改过名时可能有一二十个名字（其中大量是抖音给游客生成的 douXXXXXXX），
   * 卡片上只内联"像真名"的几个，其余走 popover —— 见 realAliases / tempAliases。
   */
  /** 一个名字在库里的出现情况（first/last 是毫秒时间戳，用来挑"最近 2 个 + 最早 1 个"） */
  interface AliasStat {
    nickname: string
    count: number
    first?: number
    last?: number
    /** 是否为抖音自动生成的名字（douxxx / 神秘人…），由后端判定 */
    generated?: boolean
  }

  function aliasList(u: any): AliasStat[] {
    if (Array.isArray(u?.nickname_stats) && u.nickname_stats.length) {
      // 注意：这里必须把 first/last/generated 一起带出来，
      // 否则 aliasNames 的"最近/最早"排序拿不到时间、generated 判定也失效
      return u.nickname_stats.map((s: any) => ({
        nickname: s.nickname,
        count: s.count || 0,
        first: s.first || 0,
        last: s.last || 0,
        generated: !!s.generated
      }))
    }
    return (u?.db_nicknames || []).map((n: string) => ({ nickname: n, count: 0 }))
  }

  /*
   * 原来这里有一份本地的日期格式化 fmtDay()（毫秒/秒时间戳 → 2026/06/25）。
   * 它与 utils/format.ts 的 fmtSessionTime() 输出完全一致 —— 属于"同一件事两套代码"，
   * 而且空值行为已经不一致（这里 '—'、那边空串）。
   * 现在统一用共享的 fmtDate()（默认兜底就是 '—'，与本页原来一致），解析逻辑只维护一处。
   */

  /**
   * 是否为自动生成的名字：优先用后端给的 generated 字段（判定规则只维护一处），
   * 正则仅作兜底（例如后端未返回该字段时）。
   */
  const GENERATED_ALIAS_RE = /^(dou\d+|神秘人)/i

  function isGeneratedAlias(a: AliasStat): boolean {
    return typeof a.generated === 'boolean' ? a.generated : GENERATED_ALIAS_RE.test(a.nickname)
  }

  /** 真实昵称（不含自动生成的游客名），按出现次数降序（aliasList 已排好序） */
  function realAliases(u: any): AliasStat[] {
    return aliasList(u).filter((a) => !isGeneratedAlias(a))
  }

  /**
  /**
   * 卡片上展示的"真名"（全部，不含 douXXX / 神秘人 这类自动生成的匿名名）。
   * 单行 + 横向滚动展示，所以名字再多也不撑高卡片。
   */
  function aliasNames(u: any): string[] {
    const list = realAliases(u)
    if (!list.length) return []
    /*
     * 显示**全部**"像真名"的曾用名（原来只给 3 个：最近 2 + 最早 1）。
     * 不撑高的办法不在这里，而在容器：单行 + 横向滚动（见模板里的 dy-alias-scroll）。
     * 排序：最近用过的在前 —— 看的人通常关心"他最近叫什么"。
     */
    return [...list].sort((a, b) => (b.last || 0) - (a.last || 0)).map((a) => a.nickname)
  }

  /** 自动生成的游客名，收进 popover 里"点开看全部" */
  function tempAliases(u: any): AliasStat[] {
    return aliasList(u).filter((a) => isGeneratedAlias(a))
  }
</script>

<style scoped lang="scss">
  /* 工具条控件圆角/间距与卡片统一（与状态监控页同一套） */
  @use '@styles/custom/douyin-toolbar.scss';

  /*
   * 首次进入的引导：占满可视区，别让页面看起来"没加载完"。
   *
   * 高度用 clamp 而不是写死：不同窗口高度下都要正好填到视口底部附近的留白，
   * 又不能在小窗口里撑出滚动条（那还不如原来矮卡片）。
   * 上限 620px 是按 1440×900 实测的可用高度（视口 900 − 顶栏/标签栏/工具条/间距 ≈ 620）。
   */
  /*
   * 注意选择器写成 `.art-card.dy-search-guide`（两个类）：
   * 库里的 `.art-card` 也是单类权重，**.art-card 的样式在这个 scoped 块之后注入**，
   * 单写 `.dy-search-guide` 会被它的 display/justify-content 盖掉（实测 justify-content 无效）。
   */
  /*
   * 统计数字用**等宽数位**：数字从 0 → 1,234 → 855.44万 变化时，
   * 每个数字占宽一致，更新/计数时不会左右抖。
   * 现在只剩「N 个匹配用户」一个数字，不再需要给分段预留 min-width。
   */
  .dy-count {
    font-variant-numeric: tabular-nums;
  }

  /*
   * 占满内容区的空态卡：「开始查询」引导 与「没有匹配」空结果 共用。
   * 用户反馈空结果那张卡片只有一小条、没占满屏，和引导态观感不一致。
   * 选择器必须写满两个类：库里 `.art-card` 也是单类权重、且在本 scoped 块之后注入，
   * 单写 `.dy-search-fill` 会被它的 display/justify-content 盖掉。
   * min-height 不裁剪：内容更高时卡片自己长高，小窗口也不会出滚动条。
   */
  .art-card.dy-search-fill {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    /* 父级 .art-full-height 已给出确定高度，这里只负责吃掉工具条之外的剩余空间。
       不要再用 100dvh - Npx 硬算：估小了卡片比可用区域高、页面永远能滚一点；
       估大了又留一条空白（用户两次反馈的就是这两个方向）。 */
    flex: 1 1 auto;
    min-height: 320px;
  }

  /*
   * 非结果态的父级：必须是 flex 列，.dy-search-fill 的 flex:1 才有参照物。
   * min-height:0 是必须的 —— flex 子项默认 min-height:auto，内容一高就不肯压缩。
   */
  .dy-search-stage {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  .dy-search-guide {
    text-align: center;
  }

  /* 空结果：主文案 + 一行可操作建议（原来只有 el-empty 自带的一行灰字） */
  .dy-search-empty__title {
    margin: 0;
    font-size: 16px;
    font-weight: 500;
    color: var(--art-gray-900);
  }

  .dy-search-empty__hint {
    margin: 6px 0 0;
    font-size: 12px;
    line-height: 1.7;
    /* gray-500 对白底只有 2.68:1（AA 小字要 4.5），所以用 gray-700 */
    color: var(--art-gray-700);
  }

  /*
   * 居中窄列：空状态内容不铺满整屏宽度。
   * 上一版两栏横向铺满 1400px，稀疏内容被拉得很散，整体像一张说明文档。
   * 600px 是实测值：5 个关键词药丸（含最长的「苏江巅峰之夜王者赛道」）正好排成一行。
   */
  .dy-search-guide__hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    width: 100%;
    max-width: 600px;
  }

  /* 图标块：与工具条里那个 36px 的图标方框同一套语言，空状态里放大到 60px */
  .dy-search-guide__icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 60px;
    height: 60px;
    margin-bottom: 8px;
    font-size: 28px;
    color: var(--theme-color);
    background: color-mix(in srgb, var(--theme-color) 14%, transparent);
    border-radius: var(--dy-radius-2xl);
  }

  .dy-search-guide__title {
    margin: 0;
    font-size: 20px;
    font-weight: 600;
    color: var(--art-gray-900);
  }

  .dy-search-guide__desc {
    margin: 0;
    font-size: 12px;
    line-height: 1.7;
    color: var(--art-gray-700);
    /*
     * 居中排版下"最后一行只剩一个字"特别显眼（窄屏实测把「…进场记录」挤成「…进场记」+「录」）。
     * pretty 会让浏览器自己平衡断行，避免孤字。桌面一行时无副作用。
     */
    text-wrap: pretty;
  }

  .dy-search-guide__chips {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
    margin-top: 14px;
    /*
     * 稳定高度：热门标签来自异步的 scopeOptions，最初只有「神秘人」1 个，
     * 加载完变 5 个（窄屏会换行）。不预留高度的话这块会先矮后高，
     * 把下面的说明文字和整张卡片一起顶动。
     * 34px = 一个 chip 的高度（12px 字号 + 上下 padding + 边框）。
     */
    min-height: 34px;
  }

  /*
   * 关键词药丸：CSS 省略号（按字形簇截断），不再用 JS 硬切。
   * 原来是 `kw.slice(0, 10) + '…'` —— 会把 emoji 的代理对/组合序列切在中间，
   * 渲染成「萱萱🍋🍋🟩…」这种半截字符（用户截图里的样子）。
   * 底色用 gray-200 而不是 gray-100：卡片本身是白的，gray-100（#f9fafb）几乎看不出是标签。
   */
  .dy-search-guide__chip {
    display: block;
    max-width: 200px;
    height: 32px;
    padding: 0 14px;
    overflow: hidden;
    font-size: 12px;
    line-height: 32px;
    color: var(--art-gray-800);
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
    background: var(--art-gray-200);
    border: 1px solid transparent;
    border-radius: 999px;
    transition:
      color 0.15s,
      background-color 0.15s,
      border-color 0.15s;
  }

  .dy-search-guide__chip:hover {
    color: var(--theme-color);
    background: color-mix(in srgb, var(--theme-color) 12%, transparent);
    border-color: color-mix(in srgb, var(--theme-color) 30%, transparent);
  }

  .dy-search-guide__hint {
    margin: 12px 0 0;
    font-size: 12px;
    line-height: 1.7;
    /* 同 .dy-search-guide__desc：避免居中排版下的孤字断行 */
    text-wrap: pretty;
    /* 原来这里是 text-g-500：白底 2.68:1 不达 AA（小字要 4.5）；gray-700 是 6.4:1 */
    color: var(--art-gray-700);
  }

  /* 第二行提示紧贴第一行，作为一个整体段落 */
  .dy-search-guide__hint + .dy-search-guide__hint {
    margin-top: 2px;
  }

  .dy-search-guide__foot {
    /* 居中列里要让分割线占满卡片宽度，不能随内容收缩 */
    width: 100%;
    /*
     * 这里**不能**用 margin-top: auto 顶到底部：
     * flexbox 里 auto margin 会先于 justify-content 吃掉全部自由空间（实测吃掉 290px），
     * 结果是内容被顶到卡片顶部、居中失效。让它跟着一起居中即可。
     */
    margin-top: 20px;
    padding-top: 14px;
    border-top: 1px solid var(--art-card-border);
    font-size: 12px;
    /* 同上：gray-500 在白底上只有 2.68:1，AA 不达标 */
    color: var(--art-gray-700);
  }

  @media (max-width: 900px) {
    /*
     * 选择器必须写满两个类：上面 `.art-card.dy-search-guide` 是两类的权重，
     * 原来这里只写 `.dy-search-guide`（一类）**压不动**，min-height 一直没真正清零。
     */
    .art-card.dy-search-guide {
      min-height: 0;
    }

    .dy-search-guide__hero {
      max-width: 100%;
    }

    /*
     * 窄屏说明压到 12px：13px 时整行 338px，比卡片内宽（393 屏下 321px）宽一点，
     * 会折出「记录」两个字的孤行。12px 时 312px，正好一行放下。
     */
    .dy-search-guide__desc {
      font-size: 12px;
    }
  }
</style>
