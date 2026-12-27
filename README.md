# AI 聚合中心（aicenter-mobile）

Android 单机版 AI 渠道账号管理与聚合工具：**Capacitor 7 + Vue 3 + TypeScript**。  
不需要连接电脑或 Hub，安装后即可在手机上管理自己的多家 AI 平台账号、签到、查看余额、使用 OFM 免费模型，并把手机变成一个 OpenAI 兼容接口。

- 应用名：**AI 聚合中心**
- 包名：`dev.aicenter.mobile`
- 当前版本：**v3.5.2**（versionCode 50）
- 最低系统：Android 6.0（API 23），targetSdk 35

> 仅用于个人学习、研究与技术交流。登录态、Cookie、API Key 只保存在本机（Android KeyStore 加密），仓库中没有内置任何可用账号或密钥。使用前请阅读 App 内《免责声明》，并遵守各平台用户协议。

## 下载安装

到本仓库的 [Releases](../../releases) 页面下载最新 APK（`aicenter-mobile-3.5.2.apk`），传到安卓手机安装即可。首次启动需要同意免责声明；后续版本使用同一签名，可直接覆盖升级并保留本机账号数据。

## 功能

- **渠道与账号池**：覆盖 35 家渠道（CodeArts、CodeBuddy、WorkBuddy、Qoder、TRAE、MiniMax、智谱、百度、讯飞 Loomy、豆包、Today 等，详见 [`35家渠道能力矩阵.csv`](./35家渠道能力矩阵.csv)），支持多账号独立管理、启停与按渠道筛选。
- **应用内登录抓取**：应用内 WebView 直达官方登录页，自动采集 Cookie / 令牌并加密保存；也支持设备码、回调链接、短信与手动粘贴凭据。
- **本机签到与积分**：TRAE / Qoder / MiniMax 本机签到，Loomy 官网积分严格解析；只展示可核实的数值，接口异常或字段缺失时如实显示未核实，不虚报。
- **余额与用量**：积分、Token 分开统计；支持上游余额快照、签到批次、FEFO 扣减、到期日历、用量账本与待核对流水。
- **OFM / 模型面板**：内置 OFM 免费模型通道与模型清单、对话、自动选模型；EAC 渠道需在电脑端 OFM 获取「API 接入」地址和 Key 后填入。
- **本机 OpenAI 兼容网关**：在手机本地（`127.0.0.1:8787`）或同一 Wi‑Fi 下提供 `/v1` 接口，支持多渠道路由、模型前缀与用量记录，可复制 Cline / Cherry Studio / OpenAI SDK 配置。
- **加密备份与恢复**：账号凭据、账本、对话与设置可导出加密备份（PBKDF2-SHA256 + AES-GCM-256）；导入前有预览、还原点与失败回滚保护。
- **其他**：深色 / 浅色主题、每日签到提醒、保活与开机补签、崩溃日志、官方入口指引。

## 从源码构建

环境要求：Node.js 18+、JDK 17+、Android SDK（Platform 35 / Build-Tools 35）。

```bash
npm ci
npm run build                 # vue-tsc 类型检查 + vite 构建到 dist/
npx cap sync android          # 把 dist/ 同步进 Android 工程
cd android
./gradlew assembleRelease     # 输出 app/build/outputs/apk/release/app-release.apk
```

浏览器预览（假数据，无需安卓设备）：

```bash
npm run build:only && node scripts/mock-hub.mjs
# 打开 http://127.0.0.1:8327
```

回归 / 冒烟脚本都在 `scripts/` 下，例如 `node scripts/loomy.test.mjs`、`node scripts/plugins35.test.mjs`、`node scripts/review-regression.mjs`。

### 发布签名

仓库**不包含**签名证书和口令。`android/app/build.gradle` 会读取被 `.gitignore` 忽略的 `android/keystore.properties`；不存在时自动退化为 debug 签名，方便新克隆直接构建。

如需自己的发布签名，在 `android/keystore.properties` 中填写：

```properties
storeFile=your-release.jks
storePassword=******
keyAlias=your-alias
keyPassword=******
```

`android/*.jks`、`android/keystore.properties` 与 `android/local.properties` 均不要提交。

## 公网共享中转

「本机网关 → 公网共享」需要你自己的中转服务与通道令牌，源码中的默认值为空，请在 App 页面里自行填写中转地址、`relayToken` 与公网 Key。公开仓库不内置任何个人服务器地址或令牌。

## 目录结构

```
src/pages/            17 个页面（首页、账号池、添加账号、签到、OFM、网关、用量、备份、设置等）
src/api/              渠道目录、登录抓取、本机存储/账本、签到适配器、OFM 与网关等 API 层
src/api/account-plugins/  35 家账号插件目录、运行时与分账号空间
src/api/ac/           财务/批次/恢复点/隐私/官方入口等核心模块
android/app/src/main/java/dev/aicenter/mobile/  原生插件（Keystore 保险箱、WebView 登录抓取、本机网关等）
scripts/              回归测试、浏览器冒烟与 mock 服务
public/brand/         渠道图标资源
35家渠道能力矩阵.csv   35 家渠道能力与官方入口说明
```

## 已知限制

- 本仓库的构建与自动化测试在 Linux 云主机完成，**未在各品牌安卓真机上逐家实测 35 家渠道的真实登录与接口**；上游改版、风控或限流可能导致部分渠道失效，届时会如实提示失败而不是伪造成功。
- EAC 的模型走官方密封网关，手机端无法直接取得会话令牌；要使用 EAC 模型，请在电脑端 OFM 的「API 接入」获取地址与 Key，再填进手机「OFM → 自建服务」。
- 自动签到、登录态抓取只是代替你在网页上完成本就可做的操作，可能受上游策略影响；请遵守各平台规则，不要用于批量注册、倒卖账号或恶意刷取。
- 其他渠道的登录方式与注意事项见 [`35家渠道能力矩阵.csv`](./35家渠道能力矩阵.csv)；如果某家页面结构变化，可在 `src/api/account-plugins/catalog.ts` 与 `src/api/login-capture.ts` 中调整。

## 免责声明

本应用不提供任何大模型服务，与各渠道官方无隶属或合作关系；所有模型、额度与积分来自你自行注册的第三方服务。软件按「现状」提供，作者不对使用或无法使用本应用造成的直接或间接损失负责。完整条款见 App 内《免责声明》（`src/api/disclaimer.ts`）。
