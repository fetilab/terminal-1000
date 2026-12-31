# 动态背景脚本开发指南

terminal-1000 支持在**任意界面**播放动态背景：纯色、图片、视频，以及本文档的主角 ——
**TypeScript 脚本**。脚本拿到一块 2D 画布和每帧回调，想画什么（代码雨、下雪、旋转甜甜圈、
时钟、粒子……）完全由你决定。

内置示例可以直接在 **设置 → 外观与通用 → 动态背景 → TS 脚本** 里选用：

| 内置脚本 | 效果 |
| --- | --- |
| `matrix` | 代码雨（Matrix rain） |
| `donut` | 旋转甜甜圈（经典 donut.c 的 2D 移植） |
| `snow` | 下雪（带微风与近大远小） |

---

## 1. 快速开始

写一个最简单的呼吸色背景，保存为 `~/my-bg.ts`：

```ts
export default function frame(api: {
  ctx: OffscreenCanvasRenderingContext2D
  width: number
  height: number
  time: number
}): void {
  const { ctx, width, height, time } = api
  const pulse = 0.5 + 0.5 * Math.sin(time * 2)
  ctx.fillStyle = `rgb(${10 + pulse * 30}, 20, ${40 + pulse * 30})`
  ctx.fillRect(0, 0, width, height)
}
```

然后在 **设置 → 外观与通用** 里：

1. 「动态背景」选 **TS 脚本**
2. 「背景脚本」填入 `/home/你/my-bg.ts`（或点右侧文件夹按钮选择）
3. 「背景可见度」调到你喜欢的透明度

保存即生效，无需重启。

## 2. 脚本契约

脚本是一个 **默认导出**，可以是「每帧函数」或「带生命周期钩子的对象」：

```ts
export interface BackgroundFrameInfo {
  ctx: OffscreenCanvasRenderingContext2D  // 2D 上下文，随便画
  canvas: OffscreenCanvas                 // 离屏画布（不是 HTMLCanvasElement）
  width: number                           // 画布物理像素宽（已乘 devicePixelRatio）
  height: number                          // 画布物理像素高
  dt: number                              // 距上一帧的秒数（帧率无关，动画请用它）
  time: number                            // 距脚本启动的秒数
}

// 形态 A：每帧函数
export default function frame(api: BackgroundFrameInfo): void

// 形态 B：对象 + 可选钩子
export default {
  frame(api: BackgroundFrameInfo): void,
  dispose?(): void,   // 脚本被换掉/关掉时调用（清理自定义定时器等）
}
```

内置示例（`apps/desktop/resources/background-scripts/`）是三种典型写法的参考：

- **matrix.ts** —— 无状态每帧函数，用半透明黑罩做拖尾衰减
- **donut.ts** —— z-buffer 逐字符光栅化，`time` 驱动旋转
- **snow.ts** —— 跨帧状态（雪片数组），按画布面积播种

## 3. 沙箱模型（重要）

背景脚本运行在**独立 Worker** 里，而不是主渲染线程：

- 主线程创建 `<canvas>` 后调用 `canvas.transferControlToOffscreen()`，通过
  `postMessage`（transfer）把 **OffscreenCanvas** 和已转译的脚本文本交给 Worker；
  Worker 里用 `canvas.getContext('2d')` 拿到 `OffscreenCanvasRenderingContext2D` 渲染。
- 脚本的全局环境是 **DedicatedWorkerGlobalScope**：没有 `window`、`document`、
  `window.t1000`、preload 桥、`ipcRenderer`、`require`/`process`/`node:fs`，
  也没有 DOM、`localStorage`/`sessionStorage`、`indexedDB` 等宿主存储。
- Worker bootstrap 会先保存自身要用的 `postMessage`/定时器引用，随后把脚本可接触的
  危险全局固定为 `undefined`（不可写、不可删），包括但不限于：
  `fetch`、`XMLHttpRequest`、`WebSocket`、`WebTransport`、`EventSource`、
  `importScripts`、`WebAssembly`、`indexedDB`、`caches`、`navigator`、`location`、
  `BroadcastChannel`、`Worker`、`SharedWorker`、`RTCPeerConnection`、`postMessage`、
  `addEventListener`、`close`、`Function`、`eval`、`process`、`require`、`module`、
  `Buffer` 等（以及它们所在的全局原型链）。
- 脚本拿到的 `api` **只有** `{ ctx, canvas, width, height, dt, time }`，
  不包含任何宿主对象或 IPC 桥。
- Worker 本身以 blob URL 启动并继承页面 CSP（`script-src 'self' blob:`，无
  `unsafe-eval`）：`eval`、`new Function`、`data:` 动态导入都会被 CSP 拦下；
  脚本自身写的 `import()` 会被 TypeScript 的 CommonJS 转译改写成 `require()`
  而 Worker 里没有 `require`。因此脚本**不能**加载 npm 包、外部脚本或做网络请求。
  也不会降低 CSP 来放行这些能力。
- 如果运行环境不支持 Worker 或 OffscreenCanvas，会直接报错不渲染，**没有**主线程
  执行回退（避免退回不安全的 `new Function`/沙箱外行为）。

与旧版文档的差异：旧版说脚本在「渲染进程主线程」执行、可用「标准 Web 平台」并读
`document`/CSS 变量 —— **已废弃**。现在脚本只能看到一块离屏 2D 画布；依赖
`document`、`getComputedStyle`、`window`、`localStorage` 或网络请求的脚本会失效。

## 4. 可用 API 与限制

- **可用**：`CanvasRenderingContext2D` 的 2D 绘制 API（通过
  `OffscreenCanvasRenderingContext2D`）、`Math`、`Date`、`performance`、普通 JS 语言特性，
  以及 `api` 里的六个字段。
- **不可用**：任何 DOM / `document` / `window` / `window.t1000` / IPC、存储、
  网络（`fetch`/XHR/WebSocket/EventSource 等）、动态加载代码（`importScripts`、
  外部 `import`、`eval`、`new Function`）、Worker 间通信与 `postMessage`。
- **帧率**：由「背景帧率上限」设置（默认 30fps）。`frame` 只会在节流后的节奏里被调；
  动画速度一律用 `dt` 缩放，不要假设固定 60fps。
- **画布尺寸**：物理像素（乘过 DPR）。窗口拉伸/缩放时主线程通过 ResizeObserver
  通知 Worker 重设 `OffscreenCanvas` 的宽高；重置尺寸会清空绘制状态（字体、变换等），
  请在每帧或尺寸变化后重新设置。
- **错误围栏**：单帧抛错会打一次日志然后跳过该帧；连续失败 30 次自动停止渲染，
  绝不会影响终端与界面（循环在 Worker 内，不会卡住主线程）。
- **dispose**：切换脚本/关闭背景时，主线程会让 Worker 调用 `dispose()` 钩子并终止
  Worker、移除画布、断开 ResizeObserver。

## 5. TS 是怎么跑起来的

脚本源码不做打包：主进程读文件后用 **TypeScript 编译器**（`transpileModule`）做类型剥离，
产物是 CommonJS；渲染层把 OffscreenCanvas 与这段 JS 一起 transfer 给沙箱 Worker，
Worker 内用 blob URL 动态 `import` 包装后的模块（CSP 允许 `blob:`，不是 eval）。

这意味着：

- 类型标注随便写（`transpileModule` 不做类型检查，写错类型不影响运行）
- 不能用 `import`/`export` 以外的模块语法，也不要用需要类型检查的装饰器等
- 文件保存后重新选择一次即可热更新（按 mtime 缓存转译产物）

## 6. 发布你的脚本

- **自用**：把 `.ts` 文件放在任意本地目录，设置里填路径即可。
- **分享**：直接发 `.ts` 文件；对方保存后同样填路径。
- **内置**：向本仓库提交 PR，把脚本放进
  `apps/desktop/resources/background-scripts/<名字>.ts`
  （默认导出 + 文件头 GPL 许可证头），并更新本文档的内置脚本表。

## 7. 主题与配色建议

背景衬在界面之下，**对比度是生命线**：整体亮度压低（示例脚本的正文字色 alpha 都 ≤ 0.9、
背景色接近黑），避免高密度高亮度图案。

由于脚本在沙箱 Worker 里**读不到 `document` 和 CSS 变量**（`getComputedStyle` 不可用），
需要主题色时请直接写死颜色，或按主题深浅提供几套常量自行选择。内置脚本用的参考色：

```ts
// 深色底与青色强调（与内置 matrix / donut 一致）
const BG = 'rgb(4, 8, 10)'
const ACCENT = '#3ec9d6'
const ACCENT_GREEN = 'rgba(140, 235, 180, 0.9)'
```
