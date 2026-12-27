/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export default component
}

/** 原生返回键桥（由 src/back.ts 注入）。 */
interface Window {
  __aicenterBack?: () => string
}
