import type { Router } from 'vue-router'

/**
 * 安卓物理返回键：由 JS 决定「退到上一页」还是「让 App 退到后台」。
 *
 * 原生 MainActivity 收到 back 时调用 `window.__aicenterBack()`：
 *  - 返回 '1' → 已在 JS 里处理（页面内部回退 / router.back）
 *  - 返回 '0' → 已在首页根路由，原生 moveTaskToBack(true) 退到桌面，
 *    **不 finish()**，所以不会杀进程，回到 App 还在原状态。
 *
 * 页面可以注册自己的拦截器（例如添加账号的三步流程先退回第 1 步）。
 */

type Interceptor = () => boolean

/** 页面级拦截器栈：后注册的先跑（弹窗 > 当前子流程 > 页面通用拦截）。 */
const interceptors: Interceptor[] = []

/** 页面挂载时注册；返回注销函数，卸载时调用。 */
export function setBackInterceptor(fn: Interceptor): () => void {
  interceptors.push(fn)
  return () => {
    const i = interceptors.lastIndexOf(fn)
    if (i >= 0) interceptors.splice(i, 1)
  }
}

export const registerBackHandler = setBackInterceptor

export function installBackHandler(router: Router): void {
  ;(window as unknown as { __aicenterBack?: () => string }).__aicenterBack = () => {
    for (const fn of [...interceptors].reverse()) {
      try {
        if (fn()) return '1'
      } catch {
        // 单个拦截器抛错不影响后面的路由回退
      }
    }
    const state = router.options.history.state as { back?: string | null } | undefined
    if (state?.back) {
      router.back()
      return '1'
    }
    // 深链直达非首页（history.state.back 为空）时，先回首页而不是把 App 切后台
    if (router.currentRoute.value.path !== '/home') {
      void router.replace('/home')
      return '1'
    }
    // 已在首页：原生 moveTaskToBack(true)，保留进程不退出
    return '0'
  }
}
