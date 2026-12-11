<template>
  <div class="douyin-page dy-stagger p-4">
    <!--
      加载失败：用共用错误态（不是空态插图），并把重试的进行中状态接上。
      原来这里是 el-empty + 一个没有 loading 的「重试」按钮（UI-AUDIT P1-10）。
    -->
    <QueryErrorState v-if="error" :message="error" :retrying="loading" @retry="load" />

    <template v-else>
      <!--
        加载态不用 v-loading 大遮罩（会在头部盖一块白板，转场很硬）。
        改成"骨架屏与真实头部同形"：头像圆 + 两行文字 + 指标格，
        加载完直接替换，视觉上几乎无跳变。
      -->
      <div v-if="loading" class="art-card p-4 md:p-5 mb-4">
        <div class="flex items-center gap-3 md:gap-4 flex-wrap">
          <el-skeleton-item variant="circle" style="width: 56px; height: 56px" />
          <div class="flex-1 min-w-0">
            <el-skeleton-item variant="h3" style="width: 30%" />
            <el-skeleton-item variant="text" style="width: 45%; margin-top: 8px" />
            <el-skeleton-item variant="text" style="width: 60%; margin-top: 8px" />
          </div>
        </div>
        <div class="grid grid-cols-2 md:grid-cols-5 gap-3 mt-4 pt-4 border-t border-g-100">
          <!-- 窄屏（2 列）下 5 个模块会排成 2+2+1，最后一块只剩半宽很难受 →
               让它（骨架与真实卡都）在窄屏占满整行 -->
          <!--
            与真实指标格同构：label 行（右侧 28px 图标块）+ mt-2 的数值行（text-xl leading-none）。
            原来用 el-skeleton rows=2（两条 13px 文本 + 16px 行距 = 62px），
            真实格是 84px（py-3.5 + 28 图标 + mt-2 + 20 数字），整块矮 22px。
          -->
          <div
            v-for="i in 5"
            :key="i"
            class="relative px-4 py-3.5 border border-g-300/85 rounded-xl max-md:last:col-span-2"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="text-xs min-w-0">
                <el-skeleton-item
                  variant="text"
                  style="width: 60%; height: 12px; vertical-align: middle"
                />
              </div>
              <span class="size-7 shrink-0 rounded-md bg-g-100" />
            </div>
            <div class="mt-2 text-xl leading-none">
              <el-skeleton-item
                variant="text"
                style="width: 80%; height: 20px; vertical-align: middle"
              />
            </div>
          </div>
        </div>
      </div>

      <!-- 头部 -->
      <div v-else class="art-card p-4 md:p-5 mb-4 relative">
        <!-- 返回信息查询：绝对定位在卡片右上角，不占行、不撑高头部 -->
        <button
          type="button"
          class="dy-profile-back"
          title="返回信息查询结果"
          aria-label="返回信息查询结果"
          @click="goBackToSearch"
        >
          <ArtSvgIcon icon="ri:arrow-left-line" class="text-xs" />
          <span class="hidden md:inline">返回查询</span>
        </button>
        <div class="flex items-center gap-4 flex-wrap">
          <div class="relative shrink-0 flex">
            <el-avatar :size="56" :src="profile?.avatar">{{ profile?.nickname?.[0] }}</el-avatar>
          </div>
          <div class="flex-1 min-w-0">
            <div
              class="text-lg font-bold text-g-900 leading-snug line-clamp-2 pr-10 md:truncate md:pr-[86px]"
              >{{ profile?.nickname || '-' }}</div
            >
            <div class="mt-1.5 flex flex-wrap items-center gap-1">
              <!-- 三个维度各一个 chip：消费力 / 偏好 / 弹幕形态 / 互动性 —— 手机上一行放得下，超出自动换行但不挤 -->
              <span
                v-if="profile?.giftStyle"
                class="inline-flex items-center rounded px-1.5 py-[1px] text-[10.5px] leading-[15px] bg-g-100 text-g-600 whitespace-nowrap"
                >{{ profile.giftStyle }}</span
              >
              <span
                v-if="profile?.giftPref"
                class="inline-flex items-center rounded px-1.5 py-[1px] text-[10.5px] leading-[15px] bg-g-100 text-g-600 whitespace-nowrap"
                >{{ profile.giftPref }}</span
              >
              <span
                v-if="profile?.danmakuStyle"
                class="inline-flex items-center rounded px-1.5 py-[1px] text-[10.5px] leading-[15px] bg-g-100 text-g-600 whitespace-nowrap"
                >{{ profile.danmakuStyle }}</span
              >
              <span
                v-if="profile?.danmakuTone === '热情互动'"
                class="inline-flex items-center rounded px-1.5 py-[1px] text-[10.5px] leading-[15px] bg-g-100 text-g-600 whitespace-nowrap"
                >{{ profile.danmakuTone }}</span
              >
            </div>
            <!-- 顶部原来在这里展示"库内名字"，用户要求去掉（需要看名字历史可去信息查询页的别名入口） -->
          </div>
        </div>

        <!--
          元信息单独一层：身份（名字 + chips）→ 元信息（活跃时间）→ 数据（统计卡）。
          原来时间紧跟在 chips 下面，两类信息挤在一起，"标签"和"时间"看起来是一件事。
        -->
        <div
          class="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] leading-relaxed text-g-400"
        >
          <span class="inline-flex items-center gap-1">
            <ArtSvgIcon icon="ri:play-circle-line" class="text-[12px] text-g-300" />
            首次活跃 {{ fmtTime(profile?.firstSeen) }}
          </span>
          <span class="inline-flex items-center gap-1">
            <ArtSvgIcon icon="ri:time-line" class="text-[12px] text-g-300" />
            最近活跃 {{ fmtTime(profile?.lastSeen) }}
          </span>
        </div>

        <!-- 关键指标：官方 tile 语言（图标块 + 数字 + 标签）；数字口径 P1-7 -->
        <!-- 窄屏 2 列时 5 个模块排成 2+2+1：最后一块（礼物流水）占满整行，见下面的 class -->
        <div class="grid grid-cols-2 md:grid-cols-5 gap-3 mt-4 pt-4 border-t border-g-100">
          <!--
            版式跟总览页的统计卡一致：**标签在上、数字在下、图标在右上角**。
            数字一律单行（nowrap + truncate）：窄屏 2 列时「390.29万」原来会折成两行，
            把这张卡撑高、同一行的另一张矮一截（用户反馈"数据太大把模块大小改变了"）。
          -->
          <div
            v-for="s in stats"
            :key="s.label"
            class="relative px-4 py-3.5 border border-g-300/85 rounded-xl max-md:last:col-span-2"
          >
            <!-- 标签和图标同一行（flex）：图标不再绝对定位压字，标签不会和图标重叠 -->
            <div class="flex items-center justify-between gap-2">
              <span class="min-w-0 truncate text-xs text-g-500">{{ s.label }}</span>
              <span class="size-7 shrink-0 rounded-md flex-cc bg-theme/10">
                <ArtSvgIcon :icon="s.icon" class="text-xs text-theme" />
              </span>
            </div>
            <div
              class="mt-2 text-xl font-medium leading-none whitespace-nowrap tabular-nums truncate max-md:text-lg"
              :title="s.title || s.value"
            >
              {{ s.value }}
            </div>
          </div>
        </div>
      </div>

      <!--
        手机端：把三列卡片切成三个 tab（概览 / 场次 / 明细）。
        桌面不渲染这条，页面保持原来的整页滚动；tab 只控制下面卡片的显隐。
      -->
      <DyMobileTabs v-if="isMobile && !loading" v-model="mobileTab" :tabs="mobileTabs" />

      <!--
        加载中：**同形骨架**，与真实网格同样的 el-row/el-col/卡片结构与卡片标题。
        原来这里是「加载中先不渲染」，只有上面那张头部卡有骨架 ——
        结果整页在加载态只剩一屏（实测页面总高 852px = 正好一屏），
        数据到达时下面 6 个卡片一次性长出来，页面整体往下跳一大截。
        行骨架复用 .dy-rank-row / .dy-row-link，所以移动端的行高、头像、徽标尺寸
        （见 douyin-mobile.scss 的窄屏榜单行规则）会自动作用到骨架上，不需要在这里写死。
      -->
      <el-row v-if="loading" :gutter="20" class="dy-profile-grid">
        <!-- 左列 -->
        <el-col :sm="24" :md="12">
          <div class="art-card p-5 mb-5">
            <div class="art-card-header"
              ><div class="title"><h4>常用礼物</h4></div></div
            >
            <div class="flex flex-col gap-2.5 mt-4">
              <div
                v-for="i in 5"
                :key="i"
                class="dy-rank-row flex items-center gap-2.5 rounded-xl bg-g-100/50 px-3 py-2 min-h-[52px]"
              >
                <span class="w-6 h-6 rounded-md shrink-0 overflow-hidden">
                  <el-skeleton-item variant="text" style="width: 100%; height: 100%" />
                </span>
                <el-skeleton-item variant="text" class="!size-7 shrink-0" />
                <el-skeleton-item variant="text" style="flex: 1; height: 16px" />
                <el-skeleton-item
                  variant="text"
                  style="width: 50px; height: 14px; flex: 0 0 auto"
                />
              </div>
            </div>
          </div>

          <div class="art-card p-5 flex flex-col">
            <div class="art-card-header"
              ><div class="title"><h4>活跃时段</h4></div></div
            >
            <div class="flex items-end gap-0.5 h-24 flex-1 min-h-24">
              <el-skeleton-item
                v-for="i in 12"
                :key="i"
                variant="rect"
                class="flex-1 !rounded-t"
                :style="{ height: 20 + ((i * 37) % 80) + '%' }"
              />
            </div>
            <div class="flex justify-between text-xs text-g-400 mt-1">
              <span>0 点</span><span>12 点</span><span>23 点</span>
            </div>
            <el-skeleton-item variant="text" style="width: 45%; height: 14px; margin-top: 8px" />
          </div>

          <div class="art-card p-5">
            <div class="art-card-header"
              ><div class="title"><h4>活跃场次</h4></div></div
            >
            <div class="flex flex-col gap-2.5 mt-4">
              <div
                v-for="i in 4"
                :key="i"
                class="dy-row-link flex items-center gap-3 rounded-xl bg-g-100/50 px-3 py-2.5"
              >
                <el-avatar :size="32" class="shrink-0">
                  <el-skeleton-item variant="circle" style="width: 100%; height: 100%" />
                </el-avatar>
                <div class="flex-1 min-w-0">
                  <el-skeleton-item variant="text" style="width: 55%; height: 15px" />
                  <el-skeleton-item
                    variant="text"
                    style="width: 40%; height: 12px; margin-top: 6px"
                  />
                </div>
                <el-skeleton-item
                  variant="text"
                  style="width: 48px; height: 15px; flex: 0 0 auto"
                />
              </div>
            </div>
          </div>
        </el-col>

        <!-- 右列 -->
        <el-col :sm="24" :md="12">
          <div class="art-card p-5 mb-5">
            <div class="art-card-header"
              ><div class="title"><h4>常送主播</h4></div></div
            >
            <div class="flex flex-col gap-2.5 mt-4">
              <div
                v-for="i in 5"
                :key="i"
                class="dy-rank-row flex items-center gap-2.5 rounded-xl bg-g-100/50 px-3 py-2 min-h-[52px]"
              >
                <span class="w-6 h-6 rounded-md shrink-0 overflow-hidden">
                  <el-skeleton-item variant="text" style="width: 100%; height: 100%" />
                </span>
                <el-skeleton-item variant="text" style="flex: 1; height: 16px" />
                <el-skeleton-item
                  variant="text"
                  style="width: 50px; height: 14px; flex: 0 0 auto"
                />
              </div>
            </div>
          </div>

          <div class="art-card p-5 mb-5">
            <div class="art-card-header">
              <div class="title">
                <h4>近期行为</h4>
                <p>进场每间直播间只显示最近一次</p>
              </div>
            </div>
            <div class="flex flex-col gap-2.5 mt-4">
              <div
                v-for="i in 5"
                :key="i"
                class="dy-rank-row flex items-center gap-2.5 rounded-xl bg-g-100/50 px-3 py-2"
              >
                <el-skeleton-item
                  variant="text"
                  style="width: 34px; height: 22px; flex: 0 0 auto"
                />
                <el-skeleton-item variant="text" style="flex: 1; height: 15px" />
                <el-skeleton-item
                  variant="text"
                  style="width: 56px; height: 14px; flex: 0 0 auto"
                />
              </div>
            </div>
          </div>

          <div class="art-card p-5">
            <div class="art-card-header"
              ><div class="title"><h4>馈赠明细</h4></div></div
            >
            <div class="flex flex-col gap-2.5 mt-4">
              <div
                v-for="i in 5"
                :key="i"
                class="dy-rank-row flex items-center gap-2.5 rounded-xl bg-g-100/50 px-3 py-2 min-h-[52px]"
              >
                <span class="w-6 h-6 rounded-md shrink-0 overflow-hidden">
                  <el-skeleton-item variant="text" style="width: 100%; height: 100%" />
                </span>
                <el-skeleton-item variant="text" class="!size-7 shrink-0" />
                <el-skeleton-item variant="text" style="flex: 1; height: 16px" />
                <el-skeleton-item
                  variant="text"
                  style="width: 50px; height: 14px; flex: 0 0 auto"
                />
              </div>
            </div>
          </div>
        </el-col>
      </el-row>

      <!-- 底部 6 个模块排成矩形网格（两列、行内等高、底边齐平），见 douyin-motion.scss 的 .dy-profile-grid -->
      <el-row v-else :gutter="20" class="dy-profile-grid">
        <!-- 左列 -->
        <el-col :sm="24" :md="12">
          <div class="art-card p-5 mb-5" :class="paneClass('overview')">
            <div class="art-card-header"
              ><div class="title"><h4>常用礼物</h4></div></div
            >
            <!-- 行样式与总览页一致：圆角矩形长条，不用表格分割线（用户要求） -->
            <div class="flex flex-col gap-2.5 mt-4">
              <div
                v-for="(g, i) in (profile?.topGiftsByCount || []).slice(0, 8)"
                :key="g.gift_name"
                class="dy-rank-row flex items-center gap-2.5 rounded-xl bg-g-100/50 px-3 py-2 min-h-[52px]"
              >
                <span
                  class="w-6 h-6 rounded-md flex-cc text-xs font-bold shrink-0"
                  :class="rankClass(i)"
                  >{{ i + 1 }}</span
                >
                <el-image
                  v-if="g.icon_url"
                  :src="g.icon_url"
                  fit="contain"
                  class="!size-7 shrink-0"
                  :preview-src-list="[g.icon_url]"
                  preview-teleported
                />
                <ArtSvgIcon v-else icon="ri:gift-2-line" class="text-base shrink-0 text-g-500" />
                <span class="flex-1 min-w-0 truncate text-sm text-g-800">{{ g.gift_name }}</span>
                <span class="text-xs text-g-500 shrink-0" :title="fmtTitle(g.count)"
                  >{{ fmtNum(g.count) }} 次</span
                >
                <span
                  class="text-sm font-bold text-theme shrink-0"
                  :title="fmtTitle(g.total_diamonds)"
                  >{{ fmtNum(g.total_diamonds) }}钻</span
                >
              </div>
              <el-empty
                v-if="!profile?.topGiftsByCount?.length"
                description="暂无礼物"
                :image-size="60"
              />
            </div>
          </div>

          <div class="art-card p-5 flex flex-col" :class="paneClass('overview')">
            <div class="art-card-header"
              ><div class="title"><h4>活跃时段</h4></div></div
            >
            <!-- 图表区 flex-1：矩形网格行内等高后由它吃掉多余高度，避免卡片下方留一大片空白 -->
            <div
              class="flex items-end gap-0.5 h-24 flex-1 min-h-24"
              role="img"
              :aria-label="hourBarsAria"
            >
              <div
                v-for="h in hourBars"
                :key="h.hour"
                class="hour-bar flex-1 rounded-t"
                :class="h.empty ? 'hour-bar--empty' : 'bg-theme/60'"
                :style="{ height: h.empty ? undefined : h.h + '%' }"
                :title="`${h.hour}:00 — ${h.count} 次`"
              />
            </div>
            <div class="flex justify-between text-xs text-g-400 mt-1">
              <span>0 点</span><span>12 点</span><span>23 点</span>
            </div>
            <div v-if="profile?.peakHour" class="text-xs text-g-500 mt-2">
              高峰时段：<b class="text-g-900">{{ profile.peakHour }}</b>
            </div>
          </div>

          <div class="art-card p-5" :class="paneClass('sessions')">
            <div class="art-card-header"
              ><div class="title"><h4>活跃场次</h4></div></div
            >
            <!-- 条形行 + 整行可点（与总览「最近场次」同一套交互） -->
            <!-- 固定高度 + 卡内滚动：场次可能上百条，全铺出来卡片会非常长（用户要求） -->
            <div class="flex flex-col gap-2.5 mt-4 max-h-[360px] overflow-y-auto dy-scroll">
              <div
                v-for="s in profile?.activeSessions || []"
                :key="s.id"
                class="dy-row-link flex items-center gap-3 rounded-xl bg-g-100/50 px-3 py-2.5"
                role="button"
                tabindex="0"
                :aria-label="`查看场次 #${s.id} 详情`"
                @click="goDetail(s.id)"
                @keydown.enter.prevent="goDetail(s.id)"
                @keydown.space.prevent="goDetail(s.id)"
              >
                <el-avatar :size="32" :src="s.streamer_avatar || undefined" class="shrink-0">{{
                  s.streamer_name?.[0] || '场'
                }}</el-avatar>
                <div class="flex-1 min-w-0">
                  <div class="text-sm truncate">{{ s.streamer_name || '未知主播' }}</div>
                  <div class="text-xs text-g-500 truncate">{{ fmtTime(s.start_time) }}</div>
                </div>
                <span
                  class="text-sm font-bold text-theme shrink-0"
                  :title="fmtTitle(s.session_diamonds)"
                  >{{ fmtNum(s.session_diamonds) }}钻</span
                >
                <ArtSvgIcon icon="ri:arrow-right-s-line" class="text-base text-g-400 shrink-0" />
              </div>
              <el-empty
                v-if="!profile?.activeSessions?.length"
                description="暂无数据"
                :image-size="60"
              />
            </div>
          </div>
        </el-col>

        <!-- 右列 -->
        <el-col :sm="24" :md="12">
          <div class="art-card p-5 mb-5" :class="paneClass('sessions')">
            <div class="art-card-header"
              ><div class="title"><h4>常送主播</h4></div></div
            >
            <div class="flex flex-col gap-2.5 mt-4">
              <div
                v-for="(s, i) in profile?.topStreamers || []"
                :key="s.name"
                class="dy-rank-row flex items-center gap-2.5 rounded-xl bg-g-100/50 px-3 py-2 min-h-[52px]"
              >
                <span
                  class="w-6 h-6 rounded-md flex-cc text-xs font-bold shrink-0"
                  :class="rankClass(i)"
                  >{{ i + 1 }}</span
                >
                <span class="flex-1 min-w-0 truncate text-sm text-g-800">{{ s.name }}</span>
                <span class="text-xs text-g-500 shrink-0" :title="fmtTitle(s.count)"
                  >{{ fmtNum(s.count) }} 次</span
                >
                <span class="text-sm font-bold text-theme shrink-0" :title="fmtTitle(s.diamonds)"
                  >{{ fmtNum(s.diamonds) }}钻</span
                >
              </div>
              <el-empty
                v-if="!profile?.topStreamers?.length"
                description="暂无数据"
                :image-size="60"
              />
            </div>
          </div>

          <div class="art-card p-5 mb-5" :class="paneClass('detail')">
            <div class="art-card-header">
              <div class="title">
                <h4>近期行为</h4>
                <p>进场每间直播间只显示最近一次</p>
              </div>
            </div>
            <!--
              原来是 el-timeline（带竖线 + 圆点）→ 改成与总览一致的条形行。
              固定高度 + 卡内滚动：最多 10 条会把整行撑到 500px+，
              与旁边"活跃时段"以及下面的"活跃场次 / 馈赠明细"高度口径不一致。
            -->
            <div class="flex flex-col gap-2.5 mt-4 max-h-[360px] overflow-y-auto dy-scroll">
              <div
                v-for="(a, i) in (profile?.recent_actions || []).slice(0, 80)"
                :key="i"
                class="dy-rank-row dy-recent-row flex items-start gap-2 rounded-xl bg-g-100/50 px-3 py-2"
              >
                <el-tag
                  size="small"
                  :type="a.type === 'gift' ? 'warning' : a.type === 'member' ? 'success' : 'info'"
                  class="dy-recent-tag shrink-0 !border-none"
                >
                  {{ a.type === 'gift' ? '礼物' : a.type === 'member' ? '进场' : '弹幕' }}
                </el-tag>
                <!--
                  一行自然流式排版：标签 | 内容 · 直播间 · 时间。
                  之前试过「两行网格」「直播间单独一行」「时间右对齐」都别扭：
                  标签和内容之间被网格列撑出空隙、不同行的高度也不一致。
                  现在内容/直播间/时间都是行内元素，超长就整体换行（内容永远不会被截断），
                  标签固定在最左，行高随内容自然增长 —— 没有空档、也没有对不齐。
                -->
                <div class="dy-recent-body min-w-0 flex-1">
                  <!-- 弹幕内容里的 [比心] 这类是抖音表情代码，交给 emojiHtml 渲染成图，不要当纯文本显示 -->
                  <div
                    class="dy-recent-text text-sm text-g-700"
                    v-html="emojiHtml(a.content)"
                  ></div>
                  <!-- 第二行（窄屏）：直播间 · 时间；宽屏由 CSS 改成行内，接在内容后面 -->
                  <div class="dy-recent-meta">
                    <span v-if="a.streamer" class="dy-recent-room">{{ a.streamer }}</span>
                    <span v-else-if="a.type === 'member'" class="dy-recent-room">未知直播间</span>
                    <span class="dy-recent-time">{{ isMobile ? shortTime(a.time) : a.time }}</span>
                  </div>
                </div>
              </div>
              <el-empty
                v-if="!profile?.recent_actions?.length"
                description="暂无行为"
                :image-size="60"
              />
            </div>
          </div>

          <div class="art-card p-5" :class="paneClass('detail')">
            <div class="art-card-header"
              ><div class="title"><h4>馈赠明细</h4></div></div
            >
            <!-- 固定高度 + 卡内滚动（与活跃场次同一套） -->
            <div class="flex flex-col gap-2.5 mt-4 max-h-[360px] overflow-y-auto dy-scroll">
              <div
                v-for="(g, i) in profile?.giftBreakdown || []"
                :key="g.gift_name"
                class="dy-rank-row flex items-center gap-2.5 rounded-xl bg-g-100/50 px-3 py-2 min-h-[52px]"
              >
                <span
                  class="w-6 h-6 rounded-md flex-cc text-xs font-bold shrink-0"
                  :class="rankClass(i)"
                  >{{ i + 1 }}</span
                >
                <el-image
                  v-if="g.icon_url"
                  :src="g.icon_url"
                  fit="contain"
                  class="!size-7 shrink-0"
                  :preview-src-list="[g.icon_url]"
                  preview-teleported
                />
                <ArtSvgIcon v-else icon="ri:gift-2-line" class="text-base shrink-0 text-g-500" />
                <span class="flex-1 min-w-0 truncate text-sm text-g-800">{{ g.gift_name }}</span>
                <span class="text-xs text-g-500 shrink-0" :title="fmtTitle(g.count)"
                  >{{ fmtNum(g.count) }} 次</span
                >
                <span
                  class="text-sm font-bold text-theme shrink-0"
                  :title="fmtTitle(g.total_diamonds)"
                  >{{ fmtNum(g.total_diamonds) }}钻</span
                >
              </div>
              <el-empty
                v-if="!profile?.giftBreakdown?.length"
                description="暂无数据"
                :image-size="60"
              />
            </div>
          </div>
        </el-col>
      </el-row>
    </template>
  </div>
</template>

<script setup lang="ts">
  import { computed, onMounted, ref } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { fetchUser, type UserProfile } from '@/api/douyin'
  import { fmtNum, fmtTime, fmtTitle, rankClass } from '@/utils/format'
  import { emojiHtml } from '@/utils/douyin-emoji'
  import { apiErrorMessage } from '@/utils/douyin-error'
  import { useIsMobile } from '@/hooks/core/useIsMobile'

  defineOptions({ name: 'DouyinProfile' })

  const route = useRoute()
  const router = useRouter()
  const secUid = String(route.params.secUid)
  const profile = ref<UserProfile | null>(null)
  const loading = ref(true)
  const error = ref('')

  /* ---------- 手机端 tab（概览 / 场次 / 明细） ---------- */
  const { isMobile } = useIsMobile()
  const mobileTab = ref('overview')
  const mobileTabs = [
    { key: 'overview', label: '概览' },
    { key: 'sessions', label: '场次' },
    { key: 'detail', label: '明细' }
  ]
  /** 手机上只显示当前 tab 的卡片；桌面返回空串（不影响布局） */
  function paneClass(key: string): string {
    if (!isMobile.value) return ''
    return mobileTab.value === key ? 'dy-mobile-pane--on' : 'dy-mobile-pane--off'
  }

  /**
   * 返回信息查询结果。
   * 搜索页是 keep-alive 的，router.back() 能把它连同查询条件、滚动位置一起还原；
   * 直接打开链接（没有历史）时退回到搜索页本身。
   */
  function goBackToSearch() {
    if (window.history.state?.back) router.back()
    else router.push('/douyin/search')
  }

  /*
   * 原来这里有一份本地的 fmtTs()：输出「2026-10-14 12:00」（半角短横线），
   * 而全站其它地方用 utils 的 fmtTime() 都是「2026/10/14 12:00」（斜杠）——
   * 同一个页面上，"首次活跃"是短横线、点进某个场次就变斜杠，看着像两个产品。
   * 现在统一用共享的 fmtTime()；粒度（精确到分钟）保持不变，只统一写法。
   */

  /** 窄屏近期行为里省略年份：2026-10-11 02:07 -> 10-11 02:07（一行放得下，不用拆日期） */
  function shortTime(t: string | null | undefined) {
    return String(t || '').replace(/^\d{4}-/, '')
  }

  const stats = computed(() => {
    const p = profile.value
    const raw: { label: string; value: number | undefined; icon: string }[] = [
      { label: '累计钻石', value: p?.total_diamonds, icon: 'ri:diamond-line' },
      { label: '送礼次数', value: p?.gift_count, icon: 'ri:gift-2-line' },
      { label: '礼物种类', value: p?.gift_types_count, icon: 'ri:price-tag-3-line' },
      { label: '弹幕条数', value: p?.danmakuCount, icon: 'ri:chat-3-line' },
      { label: '活跃场次', value: p?.activeSessionCount, icon: 'ri:live-line' }
    ]
    return raw.map((s) => ({
      label: s.label,
      icon: s.icon,
      value: s.value === undefined ? '-' : fmtNum(s.value),
      title: s.value === undefined ? '' : fmtTitle(s.value)
    }))
  })

  function goDetail(sessionId: number) {
    router.push(`/douyin/detail/${sessionId}`)
  }

  /**
   * 24 小时柱状：按最大值归一化到百分比高度。
   *
   * 原来 `count === 0 ? 2` 会把「没有活动的小时」也画成一根可见的柱子，
   * 而且和真实数据同色 —— 读图结论直接被污染（看起来每个小时都有人送礼）。
   * 现在 0 用 0 高度 + 一条独立的浅色基线表达「这一小时确实没有」，
   * 并且加了个 `empty` 标记让模板用不同颜色渲染。
   */
  const hourBars = computed(() => {
    const map = new Map<number, number>()
    for (const h of profile.value?.hourStats || []) {
      const hour = Number(h.hour)
      if (Number.isFinite(hour)) map.set(hour, Number(h.count) || 0)
    }
    const values = Array.from({ length: 24 }, (_, i) => map.get(i) || 0)
    const max = Math.max(...values, 1)
    return values.map((count, hour) => ({
      hour: String(hour).padStart(2, '0'),
      count,
      empty: count === 0,
      // 0 就是 0（靠基线表达"这一格存在但为空"），非 0 至少 6% 保证可见
      h: count === 0 ? 0 : Math.max(6, Math.round((count / max) * 100))
    }))
  })

  /** 活跃时段柱状图的无障碍摘要（4.5px 宽的柱子没法逐根朗读） */
  const hourBarsAria = computed(() => {
    const total = (profile.value?.hourStats || []).reduce((s, h) => s + (Number(h.count) || 0), 0)
    const peak = profile.value?.peakHour
    return `送礼活跃时段分布，共 ${total} 次${peak ? `，高峰 ${peak}` : ''}`
  })

  async function load() {
    loading.value = true
    error.value = ''
    try {
      profile.value = await fetchUser(secUid)
    } catch (e: unknown) {
      // 后端在「该用户没有任何送礼记录」时返回 404 —— 给一句人话，
      // 不要把内部字段名和 64 字符的 sec_uid 抛给用户（UI-AUDIT P1-10）
      const status = (e as { response?: { status?: number } })?.response?.status
      error.value =
        status === 404
          ? '没有找到这个用户的互动记录（该用户可能没有送礼或弹幕数据）'
          : apiErrorMessage(e, '用户画像加载失败')
    } finally {
      loading.value = false
    }
  }

  onMounted(load)
</script>

<style scoped>
  /*
   * 活跃时段柱状图。
   *
   * 两个细节：
   *   1) 有数据的小时：悬停加深，且只在真指针设备上启用（触屏会误触发）
   *   2) 没有数据的小时：**不是**一根和真数据同色的柱子，而是一条浅色基线，
   *      否则"每个小时都有人送礼"这种错误结论会被读出来
   */
  .hour-bar {
    transition: background-color var(--dy-dur-fast) ease;
  }

  @media (hover: hover) and (pointer: fine) {
    .hour-bar:not(.hour-bar--empty):hover {
      background-color: var(--theme-color);
    }
  }

  /* 空小时：2px 基线，颜色明显弱于真实数据 */
  .hour-bar--empty {
    height: 2px;
    background-color: var(--art-gray-300);
  }
  /* ---------- 手机端 tab：只显示当前那一组卡片 ---------- */
  @media (max-width: 767px) {
    .dy-mobile-pane--off {
      display: none !important;
    }
  }

  /*
   * 返回信息查询：跟昵称同一行的**浅底圆角矩形按钮**（与详情页头部按钮同一套语言）。
   * 不用胶囊（全圆角在卡片里显得突兀），也不用纯文字链（看着不像能点）。
   */
  .dy-profile-back {
    position: absolute;
    top: 12px;
    right: 14px;
    display: inline-flex;
    gap: 3px;
    align-items: center;
    height: 28px;
    padding: 0 9px;
    font-size: 12px;
    color: var(--art-gray-600);
    cursor: pointer;
    background: var(--art-gray-100);
    border: 0;
    border-radius: var(--dy-radius-md);
    transition:
      color 0.15s,
      background-color 0.15s;

    &::after {
      position: absolute;
      inset: -6px -4px;
      content: '';
    }

    &:hover {
      color: var(--theme-color);
      background: color-mix(in srgb, var(--theme-color) 12%, transparent);
    }
  }
</style>
