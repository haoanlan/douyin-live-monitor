import type { App } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'
import { staticRoutes } from './routes/staticRoutes'
import { configureNProgress } from '@/utils/router'
import { setupBeforeEachGuard } from './guards/beforeEach'
import { setupAfterEachGuard } from './guards/afterEach'

/**
 * 页面滚动位置记忆：fullPath → scrollTop。
 *
 * 为什么需要：滚动容器是布局里的 #app-main。从场次列表点进某个场次详情、
 * 再点「场次列表」返回时，列表是 KeepAlive 缓存的（筛选条件都还在），
 * 但滚动位置会被 scrollBehavior 归零 —— 用户看到的是一份"回到顶部"的列表，
 * 得重新找刚才那一行，很廉价。
 *
 * 浏览器前进/后退由 vue-router 的 savedPosition 负责；
 * 这里专门补"页面内按钮返回"这一类（push 到父级路径）。
 * 位置在 beforeEach 里保存（那时 DOM 还没换）。
 */
export const scrollMemory = new Map<string, number>()

/**
 * 导航栈（最近访问过的 fullPath，末尾是当前页）。
 *
 * 用来判断"这次跳转是不是回到了上一页"（A → B → A）。
 * 为什么不用路径前缀判断：场次详情是 /douyin/detail/287，**不是** /douyin/sessions 的子路径，
 * `from.path.startsWith(to.path + '/')` 永远不成立（我第一版就是这么写的，实测没生效）。
 * 栈判断与实际操作一致：用户在 B 点「返回 A」时，栈尾部是 [... , A, B]，
 * 目标 A 正好是"末两项之前"的那一项。
 */
const navStack: string[] = []

/** 守卫里调用：记录本次要去的页面 */
export function rememberNavigation(fullPath: string): void {
  if (!fullPath) return
  if (navStack[navStack.length - 1] === fullPath) return
  navStack.push(fullPath)
  if (navStack.length > 50) navStack.shift()
}

/** 目标页面是否正好是"当前页的上一页"（= 用户点了返回） */
function isBackToPreviousPage(targetFullPath: string): boolean {
  return navStack.length >= 3 && navStack[navStack.length - 3] === targetFullPath
}

// 创建路由实例
export const router = createRouter({
  history: createWebHashHistory(),
  routes: staticRoutes, // 静态路由
  /*
   * 切页滚动复位 / 恢复。
   *
   * - 浏览器前进/后退：用浏览器给的位置（savedPosition）；
   * - **点「返回」回到上一页**（如 场次详情 → 场次列表）：恢复上次的位置 —— 这才是"返回"的预期；
   * - 其它跳转（菜单、链接）：回到顶部；
   * - 同一路径只换 query：不动（避免翻页/筛选被弹回顶部）。
   */
  scrollBehavior(to, from, savedPosition) {
    if (savedPosition) return savedPosition
    if (to.path === from.path) return false

    // scrollMemory 是 Map，取不到就是 undefined —— 原来直接拿去和 0 比较、
    // 又赋给 scrollTop（声明为 number），vue-tsc 报 TS18048/TS2322。
    /*
     * 只靠返回值，不再手动改 scrollTop：
     * 手动赋值和 vue-router 应用返回值的时机不一致，afterEach 里还有一次补偿赋值，
     * 三处写同一个位置，后退时偶尔会差几像素。
     * 注意 { top: 0 } 滚的是 window，这里滚动容器是 #app-main，必须带上 el。
     */
    const remembered = scrollMemory.get(to.fullPath) ?? 0
    /*
     * 非 pop 导航**不在这里滚**。
     *
     * vue-router 的 scrollBehavior 在导航完成时就执行，而 out-in 过渡里旧页此刻还在场；
     * 在这里返回任何位置都会让用户看到「旧页被拽到那个位置」（实测：滚到 420 点进场次详情，
     * 列表先跳回顶部，然后才进场次详情）。
     *
     * 之前这里写 { el: '#app-main', top: 0 } 更糟：vue-router 把 el 解释成
     * 「把 window 滚到该元素位置」，top = rect.top - scrollRect.top - position.top，
     * 手机端滚到 420 时 rect.top = -420 → window.scrollTo({top:-420})，等于强制回顶。
     *
     * 现在统一交给 art-page-content 的 onTransitionEnter（before-enter 时机，
     * 旧页已移除、新页未插入）去归零，用户看不到跳变。
     */
    if (isBackToPreviousPage(to.fullPath) && remembered > 0) return false
    return false
  }
})

// 初始化路由
export function initRouter(app: App<Element>): void {
  configureNProgress() // 顶部进度条
  setupBeforeEachGuard(router) // 路由前置守卫
  setupAfterEachGuard(router) // 路由后置守卫
  app.use(router)
}

// 主页路径，默认使用菜单第一个有效路径，配置后使用此路径
export const HOME_PAGE_PATH = ''
