/**
 * useLayoutHeight - 页面布局高度管理
 *
 * 自动计算和管理页面内容区域的高度，确保内容区域能够正确填充剩余空间。
 * 监听头部元素高度变化，动态调整内容区域高度，避免出现滚动条或布局错乱。
 *
 * ## 主要功能
 *
 * 1. 动态高度计算 - 根据头部元素高度自动计算内容区域高度
 * 2. 响应式监听 - 自动监听元素尺寸变化并更新高度
 * 3. CSS 变量同步 - 自动更新 CSS 变量，方便全局使用
 * 4. 灵活配置 - 支持自定义间距、CSS 变量名等
 * 5. 自动查找模式 - 提供通过 ID 自动查找元素的便捷方式
 *
 * @module useLayoutHeight
 * @author Art Design Pro Team
 */

import { ref, computed, watch, onMounted } from 'vue'
import { useElementSize } from '@vueuse/core'

/**
 * 页面容器高度配置
 */
interface LayoutHeightOptions {
  /** 额外的间距（默认 15px） */
  extraSpacing?: number
  /** 是否自动更新 CSS 变量（默认 true） */
  updateCssVar?: boolean
  /** CSS 变量名称（默认 '--art-full-height'） */
  cssVarName?: string
}

export function useLayoutHeight(options: LayoutHeightOptions = {}) {
  const { extraSpacing = 15, updateCssVar = true, cssVarName = '--art-full-height' } = options

  // 元素引用
  const headerRef = ref<HTMLElement>()
  const contentHeaderRef = ref<HTMLElement>()

  // 使用 VueUse 自动监听元素尺寸变化
  const { height: headerHeight } = useElementSize(headerRef)
  const { height: contentHeaderHeight } = useElementSize(contentHeaderRef)

  // 计算容器最小高度（响应式）
  const containerMinHeight = computed(() => {
    const totalHeight = headerHeight.value + contentHeaderHeight.value + extraSpacing
    /* 100dvh：移动端地址栏收起/展开时 100vh 不跟着变，页面高度会跳 */
    return `calc(100dvh - ${totalHeight}px)`
  })

  if (updateCssVar) {
    watch(
      containerMinHeight,
      (newHeight) => {
        /*
         * 还没拿到 header 元素时不要写：此刻两个高度都是 0，
         * 会先写成 calc(100dvh - 15px)（比真值大一截），再被纠正 —— 首屏就跳一下。
         * onMounted 绑定元素后 useElementSize 测到真实高度，watch 会自然再触发。
         */
        if (!headerRef.value && !contentHeaderRef.value) return
        requestAnimationFrame(() => {
          document.documentElement.style.setProperty(cssVarName, newHeight)
        })
      },
      { immediate: true }
    )
  }

  return {
    /** 容器最小高度（响应式） */
    containerMinHeight,
    /** 头部元素引用 */
    headerRef,
    /** 内容头部元素引用 */
    contentHeaderRef,
    /** 头部高度（响应式） */
    headerHeight,
    /** 内容头部高度（响应式） */
    contentHeaderHeight
  }
}

/**
 * 通过 ID 自动查找元素的布局高度管理
 * 适用于无法直接获取元素引用的场景
 *
 * @param headerIds 头部元素的 ID 数组
 * @param options 配置选项
 *
 * ```
 */
export function useAutoLayoutHeight(
  headerIds: string[] = ['app-header', 'app-content-header'],
  options: LayoutHeightOptions = {}
) {
  const { extraSpacing = 15, updateCssVar = true, cssVarName = '--art-full-height' } = options

  // 创建元素引用
  const headerRef = ref<HTMLElement>()
  const contentHeaderRef = ref<HTMLElement>()

  // 使用 VueUse 自动监听元素尺寸变化
  const { height: headerHeight } = useElementSize(headerRef)
  const { height: contentHeaderHeight } = useElementSize(contentHeaderRef)

  // 计算容器最小高度（响应式）
  const containerMinHeight = computed(() => {
    const totalHeight = headerHeight.value + contentHeaderHeight.value + extraSpacing
    /* 100dvh：移动端地址栏收起/展开时 100vh 不跟着变，页面高度会跳 */
    return `calc(100dvh - ${totalHeight}px)`
  })

  if (updateCssVar) {
    watch(
      containerMinHeight,
      (newHeight) => {
        /*
         * 还没拿到 header 元素时不要写：此刻两个高度都是 0，
         * 会先写成 calc(100dvh - 15px)（比真值大一截），再被纠正 —— 首屏就跳一下。
         * onMounted 绑定元素后 useElementSize 测到真实高度，watch 会自然再触发。
         */
        if (!headerRef.value && !contentHeaderRef.value) return
        /*
         * header 已绑定、但 useElementSize 还没量到高度时**不能写**：
         * 此刻 containerMinHeight 是 calc(100dvh - 15px)，比真值大一个顶栏高度，
         * 下一帧才被纠正 —— 信息查询这类 flex-1 页面就「刚进入时抖一下」（实测 885 → 781）。
         */
        if (headerRef.value && !headerHeight.value) return
        requestAnimationFrame(() => {
          document.documentElement.style.setProperty(cssVarName, newHeight)
        })
      },
      { immediate: true }
    )
  }

  // 在 DOM 挂载后查找元素
  onMounted(() => {
    if (typeof document === 'undefined') return
    /*
     * 直接绑定，不再套 requestAnimationFrame：
     * header 是布局的一部分，mounted 时已经在文档里。
     * 多等一帧的代价是 --art-full-height 会先被写成 calc(100dvh - 15px)
     * （两个高度都还是 0），下一帧才变成真值 —— 所有 art-full-height 页面
     * 首屏高度先大后小跳一下，正是那个「进页面抖一下」。
     */
    const header = document.getElementById(headerIds[0])
    const contentHeader = document.getElementById(headerIds[1])

    if (header) headerRef.value = header
    if (contentHeader) contentHeaderRef.value = contentHeader
  })

  return {
    /** 容器最小高度（响应式） */
    containerMinHeight,
    /** 头部元素引用 */
    headerRef,
    /** 内容头部元素引用 */
    contentHeaderRef,
    /** 头部高度（响应式） */
    headerHeight,
    /** 内容头部高度（响应式） */
    contentHeaderHeight
  }
}
