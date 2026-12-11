<template>
  <div class="douyin-page dy-stagger p-4">
    <!--
      汇总卡片。
      与「场次历史 / 场次详情」的同款卡片对齐口径（原来这里是自己一套）：
        - 高度 h-32（128px）→ h-20（80px），三个页面统一
        - 数值 24px bold + text-sm 标签 → 20px medium + text-xs 标签
        - 图标容器 size-10/text-lg → size-9/text-base
      之前同一类卡片在三个页面是三种尺寸，扫过去会觉得"这些页不是一个产品"。
    -->
    <div class="dy-stat-row">
      <div v-for="card in cards" :key="card.des" class="art-card dy-stat-card">
        <div class="min-w-0">
          <!-- pr-10 只留给**标签行**：图标在右上角，占的是这一行的高度；
               数字在下一行，横向空间应该全部给它（否则 390px 下 11 位数字会溢出）。 -->
          <div class="pr-10 text-xs text-g-500">{{ card.des }}</div>
          <!--
            标签 → 数字 → 单位 的间距都放大了（mt-1.5→mt-3、gap-1.5→gap-2）：
            原来三行挤在一起，"198 场"读起来像一坨。
            数字字号按**长度自适应**（见 numSizeClass）：真实数值会越来越长
            （188,718,167 已经是 11 位），字号跟着档位退，而不是换行或被裁掉。
            whitespace-nowrap 保证千分位数字永远不会从逗号处断成两行。
          -->
          <div class="mt-3 flex items-baseline gap-2">
            <span
              class="dy-stat-num font-bold text-g-900 leading-none tabular-nums whitespace-nowrap"
              :class="card.sizeClass"
            >
              {{ card.num }}
            </span>
            <span class="text-xs text-g-500 shrink-0">{{ card.unit }}</span>
          </div>
        </div>
        <!-- 图标缩小并移到右上角：不再和数字抢横向空间（视觉重心也回到数字上） -->
        <div class="dy-stat-icon absolute right-3.5 top-3.5 size-7 rounded-md flex-cc bg-theme/10">
          <ArtSvgIcon :icon="card.icon" class="text-xs text-theme" />
        </div>
      </div>
    </div>

    <!--
      连接异常 / 数据过时：已按用户要求改为**弹窗提示**（ElNotification，见 script 里的
      notifyOnce + 三个 watch）。原来这里是两条 el-alert 加一条 .dy-stale-bar 常驻横幅，
      占版面且刷新后仍留着。弹窗不占文档流，所以这里不再有任何内联提示块。
    -->

    <!--
      监控状态 —— 立即显示，无阻塞。
      原来这里是 `v-loading="!daemon"`：一块行内白板盖在状态卡上（用户反馈"遮罩大片空白、不够优雅"）。
      改成同形的骨架卡：宽度/高度与真实卡片一致，数据到位直接替换，没有"盖住—揭开"的过程。
    -->
    <div v-if="!daemon && !statusError" class="flex flex-wrap gap-5 mb-5">
      <div
        v-for="i in 4"
        :key="i"
        class="art-card relative flex-1 min-w-[160px] flex items-center gap-3 h-20 px-5"
      >
        <el-skeleton-item variant="button" style="width: 36px; height: 36px; border-radius: 8px" />
        <div class="min-w-0 flex-1">
          <el-skeleton-item variant="text" style="width: 40%" />
          <el-skeleton-item variant="text" style="width: 60%; margin-top: 8px" />
        </div>
      </div>
    </div>

    <div v-else class="flex flex-wrap gap-5 mb-5">
      <div class="art-card relative flex-1 min-w-[160px] flex items-center gap-3 h-20 px-5">
        <div class="size-9 rounded-lg flex-cc bg-theme/10 shrink-0">
          <ArtSvgIcon icon="ri:server-line" class="text-base text-theme" />
        </div>
        <div class="min-w-0">
          <div class="text-xs text-g-500">守护进程</div>
          <!-- 状态取失败时不再沿用上次的绿色标签（会看起来"一切正常"） -->
          <el-tag
            :type="statusError ? 'info' : daemonRunning ? 'success' : 'danger'"
            size="small"
            effect="light"
          >
            {{ statusError ? '状态未知' : daemonRunning ? '运行中' : '未运行' }}
          </el-tag>
        </div>
      </div>
      <div class="art-card relative flex-1 min-w-[160px] flex items-center gap-3 h-20 px-5">
        <div class="size-9 rounded-lg flex-cc bg-theme/10 shrink-0">
          <ArtSvgIcon icon="ri:server-line" class="text-base text-theme" />
        </div>
        <div class="min-w-0">
          <div class="text-xs text-g-500">Go 代理</div>
          <!--
            这里原来也用 daemonRunning —— 于是"监控脚本在跑"就等于"代理正常"，
            代理挂了（或者根本没启动）照样绿。现在用后端随 /api/status 给的代理探活结果。
          -->
          <el-tag
            :type="
              statusError
                ? 'info'
                : proxyHealthy
                  ? 'success'
                  : proxyReachable
                    ? 'warning'
                    : 'danger'
            "
            size="small"
            effect="light"
            style="
              max-width: 100%;
              white-space: normal;
              height: auto;
              line-height: 1.25;
              padding-top: 2px;
              padding-bottom: 2px;
            "
          >
            <template v-if="statusError">状态未知</template>
            <template v-else-if="!proxyHealthy">{{
              proxyReachable ? '响应异常' : '未运行'
            }}</template>
            <template v-else-if="proxyTag">
              <!-- 390px 手机上完整版本号会把标签顶成两行，窄屏只留补丁号 -->
              <span class="sm:hidden">正常 · {{ proxyTagShort }}</span>
              <span class="hidden sm:inline">正常 · {{ proxyTag }}</span>
            </template>
            <template v-else>正常</template>
          </el-tag>
        </div>
      </div>
      <div class="art-card relative flex-1 min-w-[160px] flex items-center gap-3 h-20 px-5">
        <div class="size-9 rounded-lg flex-cc bg-theme/10 shrink-0">
          <ArtSvgIcon icon="ri:link" class="text-base text-theme" />
        </div>
        <div class="min-w-0">
          <div class="text-xs text-g-500">WebSocket 连接</div>
          <div class="flex items-baseline gap-1">
            <span class="text-lg font-bold text-g-900">{{ connectedCount }}</span>
            <span class="text-xs text-g-500">/ {{ totalRooms }} 个房间</span>
          </div>
        </div>
      </div>
      <div class="art-card relative flex-1 min-w-[160px] flex items-center gap-3 h-20 px-5">
        <div class="size-9 rounded-lg flex-cc bg-theme/10 shrink-0">
          <ArtSvgIcon icon="ri:radio-line" class="text-base text-theme" />
        </div>
        <div class="min-w-0">
          <div class="text-xs text-g-500">录制中</div>
          <div class="flex items-baseline gap-1">
            <span class="text-lg font-bold text-g-900">{{ recordingCount }}</span>
            <span class="text-xs text-g-500">个</span>
          </div>
        </div>
      </div>
    </div>

    <!--
      历史总览取不到时的说明已合并到上方的 connAlert（原来这里是第二条红条）。
      单独失败时 connAlert 会只显示这一条，仍然看得见原因；不再重复堆两条。
    -->

    <!-- 在线峰值 + 热门礼物 -->
    <el-row :gutter="20">
      <el-col :sm="24" :md="14" :lg="14">
        <div class="art-card p-5 h-105 mb-5">
          <div class="art-card-header">
            <div class="title">
              <h4>在线峰值场次</h4>
              <p>历史在线人数 Top 5</p>
            </div>
          </div>
          <!-- 与真实行同形：24 排名 + 32 头像 + 主播/时间两行 + 人数（48px/行） -->
          <div v-if="!overview && !overviewError" class="flex flex-col gap-2.5 mt-4 relative">
            <div
              v-for="i in 5"
              :key="i"
              class="dy-rank-row flex items-center gap-3 rounded-xl bg-g-100/50 px-3 py-2"
            >
              <el-skeleton-item
                variant="text"
                style="width: 24px; height: 24px; border-radius: 6px"
              />
              <el-skeleton-item variant="circle" style="width: 32px; height: 32px" />
              <!--
                每行再包一层真实字体类：容器高度由 line-height 决定
                （text-sm=13px 字号但行高 18.57px、text-xs=12px 行高 16px），
                条本身用字号高度 inline-block 居中，骨架行高与真实行完全相同。
              -->
              <div class="flex-1 min-w-0">
                <div class="text-sm">
                  <el-skeleton-item
                    variant="text"
                    style="width: 58%; height: 13px; vertical-align: middle"
                  />
                </div>
                <div class="text-xs">
                  <el-skeleton-item
                    variant="text"
                    style="width: 34%; height: 12px; vertical-align: middle"
                  />
                </div>
              </div>
              <el-skeleton-item variant="text" style="width: 56px; height: 14px" />
            </div>
          </div>
          <TransitionGroup
            v-else
            name="dy-list"
            tag="div"
            class="flex flex-col gap-2.5 mt-4 relative"
            appear
          >
            <div
              v-for="(p, i) in overview?.peakSessions || []"
              :key="p.id"
              class="dy-rank-row flex items-center gap-3 rounded-xl bg-g-100/50 px-3 py-2"
            >
              <span
                class="w-6 h-6 rounded-md flex-cc text-xs font-bold shrink-0"
                :class="rankClass(i)"
                >{{ i + 1 }}</span
              >
              <el-avatar :size="32" :src="p.streamer_avatar" class="shrink-0">{{
                p.streamer?.[0]
              }}</el-avatar>
              <div class="flex-1 min-w-0">
                <div class="text-sm truncate">{{
                  p.streamer || p.room_title || '场次 #' + p.id
                }}</div>
                <div class="text-xs text-g-500">{{ fmtTime(p.start_time) }}</div>
              </div>
              <span class="text-sm font-bold text-theme shrink-0" :title="fmtTitle(p.online_peak)"
                >{{ fmtFull(p.online_peak) }}人</span
              >
            </div>
          </TransitionGroup>
          <!-- 空态是"状态占位"，不是列表项：移出 TransitionGroup，否则它也会做一次进出动画 -->
          <el-empty
            v-if="loadFailed || (overview && !overview?.peakSessions?.length)"
            :description="loadFailed ? EMPTY_LOAD_FAILED : '暂无数据'"
            :image-size="60"
          />
        </div>
      </el-col>
      <el-col :sm="24" :md="10" :lg="10">
        <div class="art-card p-5 h-105 mb-5">
          <div class="art-card-header">
            <div class="title">
              <h4>热门礼物</h4>
              <p>累计钻石 Top 5</p>
            </div>
          </div>
          <!-- 与真实行同形：24 排名 + 28 礼物图 + 名称 + 钻石（min-h 52px） -->
          <div v-if="!overview && !overviewError" class="flex flex-col gap-2.5 mt-4 relative">
            <div
              v-for="i in 5"
              :key="i"
              class="dy-rank-row flex items-center gap-2.5 rounded-xl bg-g-100/50 px-3 py-2 min-h-[52px]"
            >
              <el-skeleton-item
                variant="text"
                style="width: 24px; height: 24px; border-radius: 6px"
              />
              <el-skeleton-item
                variant="text"
                style="width: 28px; height: 28px; border-radius: 6px"
              />
              <el-skeleton-item variant="text" style="flex: 1; height: 14px" />
              <el-skeleton-item variant="text" style="width: 64px; height: 14px" />
            </div>
          </div>
          <TransitionGroup
            v-else
            name="dy-list"
            tag="div"
            class="flex flex-col gap-2.5 mt-4 relative"
            appear
          >
            <div
              v-for="(g, i) in (overview?.topGifts || []).slice(0, 5)"
              :key="g.name"
              class="dy-rank-row flex items-center gap-2.5 rounded-xl bg-g-100/50 px-3 py-2 min-h-[52px]"
            >
              <span
                class="w-6 h-6 rounded-md flex-cc text-xs font-bold shrink-0"
                :class="rankClass(i)"
                >{{ i + 1 }}</span
              >
              <el-image
                v-if="g.icon"
                :src="g.icon"
                fit="contain"
                class="!size-7 shrink-0"
                :preview-src-list="[g.icon]"
                preview-teleported
              />
              <ArtSvgIcon v-else icon="ri:gift-2-line" class="text-base shrink-0 text-g-500" />
              <span class="flex-1 min-w-0 truncate text-sm text-g-800">{{ g.name }}</span>
              <span class="text-sm font-bold text-theme shrink-0">{{ fmtFull(g.diamonds) }}钻</span>
            </div>
          </TransitionGroup>
          <el-empty
            v-if="loadFailed || (overview && !overview?.topGifts?.length)"
            :description="loadFailed ? EMPTY_LOAD_FAILED : '暂无数据'"
            :image-size="60"
          />
        </div>
      </el-col>
    </el-row>

    <!-- 送礼榜 + 弹幕活跃 -->
    <el-row :gutter="20">
      <el-col :sm="24" :md="12" :lg="12" class="mb-5">
        <div class="art-card p-5 h-full">
          <div class="art-card-header">
            <div class="title">
              <h4>送礼榜</h4>
              <p>累计钻石 Top 5</p>
            </div>
          </div>
          <!--
            首屏骨架（UI-AUDIT P1-8）：原来数据没回来就先渲染 el-empty，
            回来后被整块替换 —— 既会被误读成「真没数据」，又让页面高度跳变（实测收缩 393px）。
          -->
          <!-- 同形骨架：与真实 .dy-rank-row 一致（24 名次 + 32 头像 + 名字 + 数值），5 行 = Top 5 -->
          <div v-if="!overview && !overviewError" class="flex flex-col gap-2.5 mt-4 relative">
            <div
              v-for="i in 5"
              :key="i"
              class="dy-rank-row flex items-center gap-3 rounded-xl bg-g-100/50 px-3 py-2"
            >
              <el-skeleton-item
                variant="text"
                style="width: 24px; height: 24px; border-radius: 6px"
              />
              <el-skeleton-item variant="circle" style="width: 32px; height: 32px" />
              <el-skeleton-item variant="text" style="flex: 1; height: 14px" />
              <el-skeleton-item variant="text" style="width: 64px; height: 14px" />
            </div>
          </div>
          <TransitionGroup
            v-else
            name="dy-list"
            tag="div"
            class="flex flex-col gap-2.5 mt-4 relative"
            appear
          >
            <div
              v-for="(u, i) in overview?.topUsers || []"
              :key="u.sec_uid || u.nickname"
              class="dy-rank-row flex items-center gap-3 rounded-xl bg-g-100/50 px-3 py-2"
              :class="u.sec_uid ? 'c-p dy-rank-clickable' : ''"
              :title="u.sec_uid ? '查看该用户画像' : ''"
              @click="openProfile(u.sec_uid)"
            >
              <span
                class="w-6 h-6 rounded-md flex-cc text-xs font-bold shrink-0"
                :class="rankClass(i)"
                >{{ i + 1 }}</span
              >
              <el-avatar :size="32" :src="u.avatar" class="shrink-0">{{
                u.nickname?.[0]
              }}</el-avatar>
              <span class="flex-1 min-w-0 text-sm truncate">{{ u.nickname }}</span>
              <span class="text-sm font-bold text-theme shrink-0">{{ fmtFull(u.diamonds) }}钻</span>
            </div>
            <el-empty
              v-if="loadFailed || !overview?.topUsers?.length"
              :description="loadFailed ? EMPTY_LOAD_FAILED : '暂无数据'"
              :image-size="60"
            />
          </TransitionGroup>
        </div>
      </el-col>
      <el-col :sm="24" :md="12" :lg="12" class="mb-5">
        <div class="art-card p-5 h-full">
          <div class="art-card-header">
            <div class="title">
              <h4>弹幕活跃</h4>
              <p>发言次数 Top 5</p>
            </div>
          </div>
          <!-- 同形骨架：与真实 .dy-rank-row 一致（24 名次 + 32 头像 + 名字 + 数值），5 行 = Top 5 -->
          <div v-if="!overview && !overviewError" class="flex flex-col gap-2.5 mt-4 relative">
            <div
              v-for="i in 5"
              :key="i"
              class="dy-rank-row flex items-center gap-3 rounded-xl bg-g-100/50 px-3 py-2"
            >
              <el-skeleton-item
                variant="text"
                style="width: 24px; height: 24px; border-radius: 6px"
              />
              <el-skeleton-item variant="circle" style="width: 32px; height: 32px" />
              <el-skeleton-item variant="text" style="flex: 1; height: 14px" />
              <el-skeleton-item variant="text" style="width: 64px; height: 14px" />
            </div>
          </div>
          <TransitionGroup
            v-else
            name="dy-list"
            tag="div"
            class="flex flex-col gap-2.5 mt-4 relative"
            appear
          >
            <div
              v-for="(d, i) in overview?.topDanmaku || []"
              :key="d.sec_uid || d.nickname"
              class="dy-rank-row flex items-center gap-3 rounded-xl bg-g-100/50 px-3 py-2"
              :class="d.sec_uid ? 'c-p dy-rank-clickable' : ''"
              :title="d.sec_uid ? '查看该用户画像' : ''"
              @click="openProfile(d.sec_uid)"
            >
              <span
                class="w-6 h-6 rounded-md flex-cc text-xs font-bold shrink-0"
                :class="rankClass(i)"
                >{{ i + 1 }}</span
              >
              <el-avatar :size="32" :src="d.avatar" class="shrink-0">{{
                d.nickname?.[0]
              }}</el-avatar>
              <span class="flex-1 min-w-0 text-sm truncate">{{ d.nickname }}</span>
              <span class="text-sm font-bold text-g-800 shrink-0" :title="fmtTitle(d.count)"
                >{{ fmtFull(d.count) }}条</span
              >
            </div>
            <el-empty
              v-if="loadFailed || !overview?.topDanmaku?.length"
              :description="loadFailed ? EMPTY_LOAD_FAILED : '暂无数据'"
              :image-size="60"
            />
          </TransitionGroup>
        </div>
      </el-col>
    </el-row>

    <!-- 最近场次 -->
    <div class="art-card p-5 mb-5">
      <div class="art-card-header">
        <div class="title">
          <h4>最近场次</h4>
          <p>最新 8 场直播记录</p>
        </div>
      </div>
      <!-- 同形骨架：真实是「最新 8 场」的两行布局，这里也画 8 行，加载完不跳高度 -->
      <div v-if="!overview && !overviewError" class="flex flex-col gap-2.5 mt-4 relative">
        <!--
          与真实 .recent-row 同形：第一行 34px 头像 + 标题/主播两行文字 + 时间 + 箭头，
          第二行 border-t 分隔后的指标。原来这里只画了 3 条 14px 文本条，
          每行比真实矮 33px，8 行差 264px —— 用户说的"骨架没占满"就是这个。
        -->
        <div v-for="i in 8" :key="i" class="recent-row rounded-xl bg-g-100/50 px-3 py-2.5">
          <div class="flex items-center gap-3">
            <el-avatar :size="34" class="shrink-0">
              <el-skeleton-item variant="circle" style="width: 100%; height: 100%" />
            </el-avatar>
            <div class="flex-1 min-w-0">
              <div class="text-sm">
                <el-skeleton-item
                  variant="text"
                  style="width: 62%; height: 13px; vertical-align: middle"
                />
              </div>
              <div class="text-xs">
                <el-skeleton-item
                  variant="text"
                  style="width: 36%; height: 12px; vertical-align: middle"
                />
              </div>
            </div>
            <el-skeleton-item variant="text" style="width: 56px; height: 16px" />
            <ArtSvgIcon icon="ri:arrow-right-s-line" class="text-base text-g-400 shrink-0" />
          </div>
          <div
            class="flex items-center gap-4 mt-2 pt-2 border-t border-g-100/80 text-xs text-g-600 flex-wrap"
          >
            <el-skeleton-item variant="text" style="width: 72px; height: 16px" />
            <el-skeleton-item variant="text" style="width: 56px; height: 16px" />
            <el-skeleton-item variant="text" style="width: 64px; height: 16px" />
          </div>
        </div>
      </div>
      <TransitionGroup
        v-else
        name="dy-list"
        tag="div"
        class="flex flex-col gap-2.5 mt-4 relative"
        appear
      >
        <div
          v-for="s in overview?.recentSessions || []"
          :key="s.id"
          class="recent-row rounded-xl bg-g-100/50 px-3 py-2.5"
          role="button"
          tabindex="0"
          :aria-label="`查看场次 #${s.id} 详情`"
          @click="goDetail(s.id)"
          @keydown.enter.prevent="goDetail(s.id)"
          @keydown.space.prevent="goDetail(s.id)"
        >
          <div class="flex items-center gap-3">
            <el-avatar :size="34" :src="s.streamer_avatar" class="shrink-0">{{
              s.streamer?.[0]
            }}</el-avatar>
            <div class="flex-1 min-w-0">
              <div class="font-medium text-sm truncate">{{ s.room_title || '场次 #' + s.id }}</div>
              <div class="text-xs text-g-500 truncate">{{ s.streamer || '-' }}</div>
            </div>
            <span class="text-xs text-g-500 shrink-0">{{ fmtTime(s.start_time) }}</span>
            <!-- 整行已经可点，这里只留一个"可进入"的视觉提示：原来是 30×18 的小按钮，
                 触屏很难命中（UI-AUDIT P1-9）。 -->
            <ArtSvgIcon icon="ri:arrow-right-s-line" class="text-base text-g-400 shrink-0" />
          </div>
          <div
            class="flex items-center gap-4 mt-2 pt-2 border-t border-g-100/80 text-xs text-g-600 flex-wrap"
          >
            <span class="flex items-center gap-1" :title="fmtTitle(s.diamonds)">
              <ArtSvgIcon icon="ri:diamond-line" class="text-g-400" />{{ fmtNum(s.diamonds) }}
            </span>
            <span class="flex items-center gap-1" :title="fmtTitle(s.danmaku)">
              <ArtSvgIcon icon="ri:chat-3-line" class="text-g-400" />{{ fmtNum(s.danmaku) }}
              条
            </span>
            <span class="flex items-center gap-1" :title="fmtTitle(s.users)">
              <ArtSvgIcon icon="ri:user-3-line" class="text-g-400" />{{ fmtNum(s.users) }}
              人
            </span>
            <span class="ml-auto flex items-center gap-1 shrink-0" :title="fmtTitle(s.online_peak)">
              <ArtSvgIcon icon="ri:signal-wifi-line" class="text-g-400" />
              <!--
                「在线峰值」这四个字在窄屏隐藏：这一行里其它三项都是「图标+数字+单位」，
                只有它多一段中文，实测在手机上把整行挤成两行（用户真机截图）。
                图标与 :title 仍在，桌面（≥640px）保持完整文字。
              -->
              <span class="hidden sm:inline">在线峰值</span>{{ fmtNum(s.online_peak) }}
            </span>
          </div>
        </div>
        <el-empty
          v-if="loadFailed || !overview?.recentSessions?.length"
          :description="loadFailed ? EMPTY_LOAD_FAILED : '暂无场次'"
          :image-size="60"
        />
      </TransitionGroup>
    </div>
  </div>
</template>

<script setup lang="ts">
  import { computed, h, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
  import { useRouter } from 'vue-router'
  import { useTransition } from '@vueuse/core'
  import { ElButton, ElNotification, type NotificationParams } from 'element-plus'
  import { fetchOverview, fetchStatus, type OverviewData, type DaemonStatus } from '@/api/douyin'
  import { fmtNum, fmtFull, fmtTitle, fmtTime, fmtAgo, rankClass } from '@/utils/format'
  import { humanizeRequestError } from '@/utils/douyin-error'
  import { consumeDataDirty } from '@/utils/data-freshness'

  defineOptions({ name: 'DouyinDashboard' })

  const router = useRouter()

  /** 总览榜单点人 → 用户画像（没有 sec_uid 的匿名条目不可点） */
  function openProfile(secUid?: string) {
    if (!secUid) return
    router.push(`/douyin/profile/${encodeURIComponent(secUid)}`)
  }

  /**
   * 最近场次：整行可点。
   * 原来只有一个 30×18 的行内「详情」按钮 —— 触屏/鼠标都很难点中（UI-AUDIT P1-9），
   * 现在整行是点击目标（保留 role/tabindex/Enter/Space 的键盘通路）。
   */
  function goDetail(sessionId: number) {
    router.push(`/douyin/detail/${sessionId}`)
  }
  const overview = ref<OverviewData | null>(null)
  const daemon = ref<DaemonStatus | null>(null)

  /**
   * P0-3：「失败」不能伪装成「正常」。
   *
   * 原来 refreshStatus / refreshOverview 都是 `catch {}` 静默吞掉异常：
   * 后端挂掉时页面照常显示最后一次成功的数据，守护进程/Go 代理的标签
   * 依旧是绿色的「运行中 / 正常」——监控工具最不可接受的失败模式。
   * 现在分别记录失败原因与"最后一次成功更新的时刻"，让数据新鲜度可见。
   */
  const statusError = ref('')
  const overviewError = ref('')
  const lastStatusAt = ref<number | null>(null)
  /** 历史总览最后一次成功的时间（用于给卡片行打"陈旧"标记） */
  const lastOverviewAt = ref<number | null>(null)
  /** 已过多久没成功刷新过状态（秒），用于提示数据是否过期 */
  const staleSeconds = ref(0)
  /** 历史总览已过多久没更新（秒） */
  const overviewStaleSeconds = ref(0)

  /**
   * 卡片里的数字是否已经不是最新的。
   * 失败、或超过 **5 分钟**没成功刷新，都算陈旧。
   * 原阈值 90 秒是按"状态轮询 10 秒一次"推的，但总览是**顺带**刷的、周期更长，
   * 90 秒里丢一次就报 —— 用户反馈"1 分钟就提醒"（90s 被格式化成"1 分钟前"）。
   * 改成 300 秒：真的停更 5 分钟才提示，偶发抖动不打扰。
   */
  /**
   * 当前是否有直播中的场次。
   * 没有直播时数据本来就不动（没人送礼物、没人发弹幕），
   * 拿"多久没更新"去报警只会误报 —— 用户反馈过"都没在录制还弹数据过期"。
   */
  const isLiveNow = computed(() => Number(overview.value?.summary?.live_sessions || 0) > 0)

  const overviewStale = computed(
    () =>
      Boolean(overviewError.value) ||
      (isLiveNow.value && overviewStaleSeconds.value > 300 && lastOverviewAt.value !== null)
  )

  /**
   * 合并后的连接异常提示。
   * 两个都失败 → 一条，标题说明"整体不可达"，正文分别列出原因与数据停在哪；
   * 只有一个失败 → 仍然单独显示，便于判断是哪个子系统的问题。
   */
  const connAlert = computed<{ type: 'error' | 'warning'; title: string; lines: string[] } | null>(
    () => {
      const both = Boolean(statusError.value && overviewError.value)
      if (both) {
        const lines = [`监控状态：${statusError.value}`, `历史总览：${overviewError.value}`]
        if (lastOverviewAt.value) {
          lines.push(
            `页面上的数据是 ${fmtAgo(lastOverviewAt.value)}（${fmtTime(lastOverviewAt.value)}）的，可能已经不准`
          )
        } else {
          lines.push('尚未成功获取过数据')
        }
        return { type: 'error', title: '无法连接后端服务 —— 页面显示的是旧数据', lines }
      }
      if (statusError.value) {
        const lines = [statusError.value]
        if (lastStatusAt.value) lines.push(`状态数据停留在 ${fmtAgo(lastStatusAt.value)}`)
        lines.push('下面四张状态卡显示的可能不是当前真实情况')
        return { type: 'error', title: '监控状态获取失败', lines }
      }
      if (overviewError.value) {
        return { type: 'error', title: '历史总览数据加载失败', lines: [overviewError.value] }
      }
      return null
    }
  )

  /**
   * "取数失败且从来没有成功过" —— 此时各榜单卡要显示"数据未加载"而不是"暂无数据"。
   * 这两句话对使用者的含义完全不同：后者会被读成"这个直播间真的没有数据"（审计 P1-11 的老问题）。
   */
  const loadFailed = computed(() => Boolean(overviewError.value) && !overview.value)
  const EMPTY_LOAD_FAILED = '数据未加载 —— 上方已说明原因，可点「重试」'

  /** 一个按钮把两边一起重取（原来是两条提示各带一个重试按钮） */
  function retryAll() {
    refreshStatus()
    refreshOverview()
  }

  /**
   * 把「连接异常 / 数据过时」从内联横幅改成**弹窗提示**（用户要求）。
   *
   * 改造前的三种表现：
   *   · 两条 el-alert 叠在页面顶部（500 与历史总览失败各一条，后来合并成一条）
   *   · 一条常驻的 .dy-stale-bar 横在卡片上方
   * 它们都占版面，且刷新后仍留在那里。现在统一走模板既有的 ElNotification。
   *
   * 关键：**只在"问题内容变化"时弹一次**。staleSeconds 每秒都在变，
   * 直接 watch 它会每秒弹一条。
   */
  const notifiedKeys = new Set<string>()
  /** 同族弹窗只留最新一条（backend 不可达时 connAlert 会先"只状态失败"再"两个都失败"，那是同一件事） */
  const openNotices = new Map<string, { close: () => void }>()

  function notifyOnce(family: string, key: string, params: NotificationParams) {
    if (!key || notifiedKeys.has(key)) return
    notifiedKeys.add(key)
    openNotices.get(family)?.close()
    const handle = ElNotification(params) as unknown as { close: () => void }
    openNotices.set(family, handle)
    // 关闭后允许同样的内容再次弹出（例如重试又失败）
    const timer = setInterval(() => {
      if (!document.querySelector('.el-notification')) {
        notifiedKeys.delete(key)
        clearInterval(timer)
      }
    }, 2000)
    setTimeout(() => clearInterval(timer), 120000)
  }

  /**
   * 同一个根因只弹一条。
   *
   * 后端整体不可达时，connAlert 已经把「状态获取失败 + 历史总览失败」合并说明过了，
   * 下面两个 watch 会再各弹一条 —— 实测一次 500 弹了 3 条（用户只会觉得吵）。
   * 所以：状态失败时不再弹"状态数据已停止更新"；总览失败时不再弹"总览不是最新"。
   */

  /** 连接恢复（两个 error 都清空）→ 关掉之前挂着的那条，避免和后续提示叠在一起 */
  watch(
    () => Boolean(statusError.value || overviewError.value),
    (failing) => {
      if (failing) return
      openNotices.get('conn')?.close()
      openNotices.delete('conn')
      notifiedKeys.forEach((k) => {
        if (k.startsWith('conn:')) notifiedKeys.delete(k)
      })
    }
  )

  /** 连接异常/加载失败 → 弹窗（带「重试」按钮） */
  watch(
    () => connAlert.value,
    (v) => {
      if (!v) return
      notifyOnce('conn', `conn:${v.title}:${v.lines.join('|')}`, {
        title: v.title,
        type: v.type === 'error' ? 'error' : 'warning',
        duration: 0,
        position: 'bottom-right',
        message: () =>
          h('div', { class: 'flex flex-col gap-2' }, [
            ...v.lines.map((line) =>
              h('div', { class: 'text-xs leading-relaxed break-all' }, line)
            ),
            h(
              ElButton,
              { size: 'small', type: 'primary', plain: true, onClick: () => retryAll() },
              () => '重试'
            )
          ])
      })
    },
    { immediate: true }
  )

  /** 状态数据久未刷新 → 弹窗（连接异常时已由 connAlert 说明，避免重复） */
  watch(
    () =>
      lastStatusAt.value && staleSeconds.value > 180 && isLiveNow.value ? lastStatusAt.value : null,
    (v) => {
      if (!v || statusError.value || document.hidden) return
      notifyOnce('stale', `stale:${v}`, {
        title: '状态数据已停止更新',
        type: 'warning',
        duration: 8000,
        position: 'bottom-right',
        message: `状态数据 ${fmtAgo(v)}更新过，自动刷新可能已停止`
      })
    },
    { immediate: true }
  )

  /** 历史总览陈旧 → 弹窗（带「立即刷新」按钮；总览失败时由 connAlert 说明） */
  watch(
    () => (overviewStale.value ? (lastOverviewAt.value ?? 0) : null),
    (v) => {
      if (v === null || overviewError.value || document.hidden) return
      notifyOnce('overview', `overview-stale:${v}:${overviewError.value}`, {
        title: '历史总览数据不是最新的',
        type: 'warning',
        duration: 8000,
        position: 'bottom-right',
        message: () =>
          h('div', { class: 'flex flex-col gap-2' }, [
            h(
              'div',
              { class: 'text-xs leading-relaxed break-all' },
              v
                ? `历史总览停留在 ${fmtAgo(v)}（${fmtTime(v)}），下面卡片里的数字不是最新的`
                : '历史总览尚未成功加载过，下面卡片里的数字可能为空或过时'
            ),
            /*
             * 采集新鲜度：用户看到"数据过期"时最容易误判成"前端坏了"，
             * 实际常见原因是**采集停了**（所以刷新当然没变化）。
             * 这里直接给出"最后一条礼物/弹幕写入时间"，一眼区分：
             *   · 刚才 → 采集在跑，是前端刷新问题
             *   · 很久以前 → 采集停了，要去状态监控/代理日志查
             */
            h(
              'div',
              { class: 'text-xs leading-relaxed' },
              (() => {
                /*
                 * 关键：用 generated_at（这份数据算出来的时刻）做基准，不要用 Date.now()。
                 * 否则拿到的是旧缓存时，"多少分钟前"会被算大一圈，看起来像采集停了。
                 */
                const g = Number(overview.value?.generated_at || 0)
                const t = Number(overview.value?.summary?.last_gift_at || 0)
                if (!t) return '采集状态未知（库里没有礼物记录）'
                const mins = g ? Math.floor((g - t) / 60000) : Math.floor((Date.now() - t) / 60000)
                if (mins <= 10) return `采集正常：最后一条礼物写入于 ${fmtAgo(t)}`
                return `⚠ 采集可能已停：最后一条礼物写入于 ${fmtAgo(t)} —— 数字不变是因为没有新数据进来，不是前端没刷新`
              })()
            ),
            h(
              ElButton,
              { size: 'small', type: 'primary', plain: true, onClick: () => refreshOverview(true) },
              () => '立即刷新'
            )
          ])
      })
    },
    { immediate: true }
  )

  const daemonRunning = computed(() => Boolean(daemon.value?.data?.running))
  /** Go 代理的真实状态（后端随 /api/status 给的轻量探活，不再拿守护进程顶替） */
  const proxyHealthy = computed(() => Boolean(daemon.value?.proxy?.healthy))
  const proxyReachable = computed(() => Boolean(daemon.value?.proxy?.reachable))
  const proxyTag = computed(() => daemon.value?.proxy?.tag || '')
  /** 窄屏用的短版本号：v2.3.3-p5 → p5（完整版本见面板宽度 ≥640px 的显示） */
  const proxyTagShort = computed(() => {
    const t = proxyTag.value
    const m = t.match(/-([0-9A-Za-z.]+)$/)
    return m ? m[1] : t
  })
  const roomStatusList = computed(() => {
    const rooms = daemon.value?.data?.rooms || {}
    return Object.values(rooms).map((s) => ({
      connected: Boolean(s?.connected),
      recording: Boolean(s?.recording)
    }))
  })
  const totalRooms = computed(() => roomStatusList.value.length)
  const connectedCount = computed(() => roomStatusList.value.filter((r) => r.connected).length)
  const recordingCount = computed(() => roomStatusList.value.filter((r) => r.recording).length)
  const hasRecording = computed(() => recordingCount.value > 0)

  const rawSessions = ref(0)
  const rawDiamonds = ref(0)
  const rawDanmaku = ref(0)
  const rawUsers = ref(0)
  const rawLikes = ref(0)

  /**
   * 数字滚动动画的缓动。
   *
   * 为什么必须自己传：@vueuse 的 useTransition 默认用**恒等函数**，而它算进度是
   *   `alpha = ease((now - startedAt) / duration)`
   * —— **alpha 没有被钳到 1**（源码里判断"是否继续"用的是上一帧的 now，
   * 下一帧完全可以越过 endAt）。只要有一帧被拖慢（页面刚加载时很常见），
   * alpha 就 > 1，数值会冲过目标再回落 —— 用户看到的"数字超过实际值又变回来"。
   * 这里用夹住的 ease-out：单调、且永远不超过目标值。
   */
  const EASE_OUT_CLAMPED = (t: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3)

  const animSessions = useTransition(rawSessions, { duration: 800, transition: EASE_OUT_CLAMPED })
  const animDiamonds = useTransition(rawDiamonds, { duration: 800, transition: EASE_OUT_CLAMPED })
  const animDanmaku = useTransition(rawDanmaku, { duration: 800, transition: EASE_OUT_CLAMPED })
  const animUsers = useTransition(rawUsers, { duration: 800, transition: EASE_OUT_CLAMPED })
  const animLikes = useTransition(rawLikes, { duration: 800, transition: EASE_OUT_CLAMPED })

  const PLACEHOLDER_CARDS = [
    { des: '直播场次', icon: 'ri:live-line', unit: '场' },
    { des: '总钻石', icon: 'ri:diamond-line', unit: '钻' },
    { des: '总弹幕', icon: 'ri:chat-3-line', unit: '条' },
    { des: '活跃用户', icon: 'ri:user-3-line', unit: '人' },
    { des: '总点赞', icon: 'ri:thumb-up-line', unit: '次' }
  ]

  /**
   * 数字字号按**长度**自适应（真实数值会一直变长）。
   *
   * 为什么需要：KPI 卡显示的是实际值，"188,718,167" 已经 11 个字符。
   * 实测（1440 / 390 两档，用 mock 放大数值跑出来的）：
   *   · 桌面 275px 卡：11 位 30px 还有 43px 余量，1000 倍（15 位）也放得下
   *   · 手机 174px 卡：固定字号时 11 位就已经 −16px（溢出），必须逐档退
   * 所以每个档位都给移动端和 md 起各一个字号，宁可小一号也不换行/截断 ——
   * 数字必须完整可读。
   *
   * 类名必须是**字面量**（Tailwind 靠扫源码生成样式），不要改成运行时拼字符串。
   */
  function numSizeClass(num: string) {
    const len = (num || '').length
    // 桌面档留足：当前最大数据 11 位（188,718,167）在 275px 卡里 30px 仍有 43px 余量，
    // 所以 ≤11 位都保持最大字号；再长才逐档退（实测 1000 倍即 15 位也放得下）。
    if (len <= 7) return 'text-2xl md:text-3xl'
    if (len <= 9) return 'text-xl md:text-3xl'
    if (len <= 11) return 'text-lg md:text-3xl'
    if (len <= 13) return 'text-base md:text-2xl'
    if (len <= 15) return 'text-sm md:text-xl'
    return 'text-xs md:text-lg'
  }

  const cards = computed(() => {
    const s = overview.value?.summary
    const RAW = [rawSessions, rawDiamonds, rawDanmaku, rawUsers, rawLikes]
    const ANIM = [animSessions, animDiamonds, animDanmaku, animUsers, animLikes]
    return PLACEHOLDER_CARDS.map((p, i) => {
      const targetStr = s ? fmtFull(RAW[i].value) : ''
      return {
        ...p,
        /*
         * 显示**真实数值**（千分位，不做万/亿缩写）。
         * 这五个数字是总览页的核心，原来 "1.89亿" / "46.54万" 这种缩写等于把精度藏起来，
         * 想核对具体量级还得去别处翻。缩写形式在别处（榜单卡右侧）仍然保留。
         *
         * Math.round：动画中的值是浮点，直接格式化会闪出小数点后的数字。
         */
        num: s ? fmtFull(Math.round(ANIM[i].value)) : '--',
        /*
         * 字号档位跟着**目标值**的位数走，而不是动画中的当前值 ——
         * 否则数字每长一位就换一次字号，滚动的 0.8 秒里字号跳来跳去（实测移动端跳了 3 次）。
         */
        sizeClass: targetStr ? numSizeClass(targetStr) : 'text-2xl md:text-3xl'
      }
    })
  })

  async function refreshStatus() {
    try {
      daemon.value = await fetchStatus()
      statusError.value = ''
      lastStatusAt.value = Date.now()
      staleSeconds.value = 0
    } catch (e) {
      // 保留上次数据，但必须明确告知"这份数据已经不可信了"
      // 文案走 humanizeRequestError：不再把 "Request failed with status code 500" 直接端给用户
      statusError.value = humanizeRequestError(e, '监控状态获取失败')
    }
  }

  /**
   * 数据加载时间：供 onActivated 的 30 秒节流判断用（见下面 onActivated 的说明）
   */
  let overviewLoadedAt = 0

  async function refreshOverview(fresh = false) {
    try {
      // fresh=true：跳过服务端 5 分钟缓存，强制重算（「立即刷新」按钮用）
      const ov = await fetchOverview(fresh)
      overview.value = ov
      overviewError.value = ''
      overviewLoadedAt = Date.now()
      lastOverviewAt.value = Date.now()
      overviewStaleSeconds.value = 0
      const s = ov?.summary
      if (s) {
        rawSessions.value = s.total_sessions || 0
        rawDiamonds.value = s.total_diamonds || 0
        rawDanmaku.value = s.total_danmaku || 0
        rawUsers.value = s.unique_users || 0
        rawLikes.value = s.total_likes || 0
      }
    } catch (e) {
      overviewError.value = humanizeRequestError(e, '总览数据加载失败')
    }
  }

  /** 每秒更新"数据已过期多久"，让使用者一眼看出这份状态是不是旧的 */
  let staleTimer: number | undefined
  function tickStale() {
    const now = Date.now()
    staleSeconds.value = lastStatusAt.value ? Math.floor((now - lastStatusAt.value) / 1000) : 0
    overviewStaleSeconds.value = lastOverviewAt.value
      ? Math.floor((now - lastOverviewAt.value) / 1000)
      : 0
  }

  // 录制停止（场次结束归档）时刷新历史总览数据
  let wasRecording = false
  watch(hasRecording, (recording) => {
    if (wasRecording && !recording) refreshOverview()
    wasRecording = recording
  })

  let statusTimer: number | undefined
  /** 总览轮询（30 秒）—— 原来总览完全没有轮询，数字只在切页/录制结束时变 */
  let overviewTimer: number | undefined

  function stopTimers() {
    if (statusTimer) clearInterval(statusTimer)
    if (staleTimer) clearInterval(staleTimer)
    if (overviewTimer) clearInterval(overviewTimer)
    statusTimer = undefined
    staleTimer = undefined
    overviewTimer = undefined
  }

  function startTimers() {
    stopTimers()
    statusTimer = window.setInterval(() => {
      // 切到别的页面时由 onDeactivated 停表；这里再挡一层"浏览器标签页被隐藏"
      if (document.visibilityState === 'visible') refreshStatus()
    }, 10000)
    staleTimer = window.setInterval(tickStale, 1000)
    /*
     * 总览轮询：30 秒一次（只在页面可见时）。
     * 原来总览**完全没有轮询** —— 卡片数字只在"首次挂载 / 切回本页 / 录制结束"时更新，
     * 直播期间用户盯着看会觉得"数据不动"。
     * 有直播中的场次时传 fresh=true 跳过服务端 5 分钟缓存，否则拿到的是同一份 JSON（约 1 秒开销）。
     */
    overviewTimer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      const live = Number(overview.value?.summary?.live_sessions || 0) > 0
      refreshOverview(live)
    }, 30000)
  }

  // keep-alive 页：切回来刷新并恢复轮询、切走立刻停。
  // 旧版只在 onUnmounted 清定时器，而这页被缓存、根本不会 unmount ——
  // 于是停在其他页面时它仍在每 10s 偷偷请求（实测复现，见 UI-AUDIT P1-7）。
  let activatedOnce = false
  onMounted(() => {
    refreshStatus()
    refreshOverview()
    startTimers()
  })
  /*
   * 切回来时除了刷新实时状态，也要补一次**历史总览**。
   * 原来只调 refreshStatus()，而总览卡（场次数/钻石/用户/榜单）没有轮询 ——
   * 切走期间结束的场次回来根本不会出现，要手动点刷新（审计 P2-14）。
   * 30 秒节流：只在数据确实可能过期时才重新取。
   */
  onActivated(async () => {
    // 首次挂载时 mounted 与 activated 都会触发，跳过以免重复请求
    if (!activatedOnce) {
      activatedOnce = true
      return
    }
    refreshStatus()
    startTimers()
    /*
     * 写操作（删场次等）打过标记时，跳过 30 秒节流直接强制刷新。
     * 服务端缓存虽已被 bustOverview() 清掉，但若因为「刚拉过不到 30 秒」而不发请求，
     * 用户删完立刻切回来看到的仍是旧数字。
     */
    if (consumeDataDirty()) {
      await refreshOverview(true)
      overviewLoadedAt = Date.now()
      return
    }
    if (Date.now() - overviewLoadedAt > 30000) {
      await refreshOverview()
      overviewLoadedAt = Date.now()
    }
  })
  onDeactivated(() => stopTimers())
  onUnmounted(() => stopTimers())
</script>

<style scoped>
  /*
   * 统计卡（.dy-stat-row / .dy-stat-card）的布局已提到全局
   * `assets/styles/custom/douyin-motion.scss`，因为状态监控页也要用同一套。
   * 别在这里重新定义 —— 否则两页会各有一套、又走回"看着像共用其实不是"的老路。
   *
   * 列表进出统一走全局 `.dy-list-*`（同上文件）：
   * 原来这里是 `transition: all 0.4s ease`，进场 translateY(10px) 而退出 translateX(-10px) ——
   * 一个纵向进、一个横向出，方向不一致，看着像"被甩出去"。现在统一纵向。
   */

  /* 「最近场次」整行可点：给出悬停与键盘焦点的可见反馈 */
  .recent-row {
    cursor: pointer;
    transition: background-color var(--dy-dur-fast) var(--dy-ease-out);
  }

  @media (hover: hover) and (pointer: fine) {
    .recent-row:hover {
      background-color: var(--art-gray-200);
    }
  }

  .recent-row:focus-visible {
    outline: 2px solid var(--theme-color);
    outline-offset: 2px;
  }

  /* 数据陈旧提示条（.dy-stale-bar）已随内联横幅一起移除，改走 ElNotification 弹窗 */
  /*
   * 可点击的榜单行：悬浮反馈与「最近场次 / 场次列表」完全一致
   * （同一个背景色 + 同一个阴影，见全局 .dy-row-link 的定义）。
   * 不可点的行没有这个 class，不会有"能点"的假象。
   */
  .dy-rank-row.dy-rank-clickable {
    cursor: pointer;
    transition:
      background-color var(--dy-dur-fast) var(--dy-ease-out),
      box-shadow var(--dy-dur-fast) var(--dy-ease-out);
  }

  @media (hover: hover) and (pointer: fine) {
    .dy-rank-row.dy-rank-clickable:hover {
      background-color: var(--art-gray-200);
      box-shadow: 0 2px 10px rgb(0 0 0 / 6%);
    }
  }

  .dy-rank-row.dy-rank-clickable:focus-visible {
    outline: 2px solid var(--theme-color);
    outline-offset: 2px;
  }
</style>
