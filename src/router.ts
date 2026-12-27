import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router'

// 单机版：没有「连接电脑」门，首屏直接是渠道首页。
const routes: RouteRecordRaw[] = [
  { path: '/', redirect: '/home' },
  { path: '/home', name: 'home', component: () => import('./pages/HomePage.vue') },
  { path: '/connect', name: 'connect', component: () => import('./pages/ConnectPage.vue'), meta: { bare: true } },
  { path: '/center', name: 'center', component: () => import('./pages/CenterPage.vue') },
  { path: '/overview', name: 'overview', component: () => import('./pages/OverviewPage.vue') },
  { path: '/accounts', name: 'accounts', component: () => import('./pages/AccountsPage.vue') },
  { path: '/account-plugins', name: 'account-plugins', component: () => import('./pages/AccountPluginsPage.vue') },
  { path: '/accounts/add', name: 'accounts-add', component: () => import('./pages/AddAccountPage.vue') },
  { path: '/login-guide', name: 'login-guide', component: () => import('./pages/LoginGuidePage.vue') },
  { path: '/checkin', name: 'checkin', component: () => import('./pages/CheckinPage.vue') },
  { path: '/chat', name: 'chat', component: () => import('./pages/ChatPage.vue') },
  { path: '/gateway', name: 'gateway', component: () => import('./pages/GatewayPage.vue') },
  { path: '/ofm', name: 'ofm', component: () => import('./pages/OfmPage.vue') },
  { path: '/usage', name: 'usage', component: () => import('./pages/UsagePage.vue') },
  { path: '/backup', name: 'backup', component: () => import('./pages/BackupPage.vue') },
  { path: '/disclaimer', name: 'disclaimer', component: () => import('./pages/DisclaimerPage.vue') },
  { path: '/settings', name: 'settings', component: () => import('./pages/SettingsPage.vue') },
  { path: '/:pathMatch(.*)*', redirect: '/home' },
]

const router = createRouter({
  history: createWebHashHistory(),
  routes,
})

export default router
