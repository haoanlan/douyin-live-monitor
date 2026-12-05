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

// 创建路由实例
export const router = createRouter({
  history: createWebHashHistory(),
  routes: staticRoutes, // 静态路由
  /*
   * 切页滚动：一律不在这里滚，统一交给 art-page-content 的 onTransitionEnter
   * （before-enter 时机：旧页已移除、新页未插入）归零，结果是「返回一律回顶部」。
   *
   * 为什么连 savedPosition 也不能用（2026-12-05）：安卓侧滑返回是 history 遍历，
   * 会带 savedPosition（历史页记的 800），而 vue-router 在导航完成时就应用它 ——
   * 此刻 out-in 的 leave 还没跑完，DOM 里仍是场次详情（876px），于是被拽到中下部，
   * 表现成「详情中段 → 跳一下 → 列表顶部」。应用内那两个返回按钮走 router.push，
   * savedPosition 为 null，所以只有侧滑才会闪。
   */
  scrollBehavior() {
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
