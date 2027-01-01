# Android 平板版

0.3.0 起有 Android 版本。桌面端的协议栈和界面**一行没有重写**：主进程跑在随包
分发的 libnode 里，界面用系统 WebView 加载同一份 React 产物，两者之间把 Electron
的 IPC 换成了本机回环 WebSocket 桥（`window.t1000.invoke / on` 契约不变）。

- 形态是**平板横屏专享**，手机竖屏没有适配
- 本地终端跑在 proot + Alpine rootfs 里（首次启动解包，约 4 MiB），
  装不了 proot 的环境自动回退系统 `sh`
- 触摸键盘条上的按键走引擎的 `pressKey`，不是自己拼转义序列，
  所以 Ctrl/Alt 粘滞、组合键、kitty 键位协议都能用
- 自签 APK，不是 Play 商店包；安装时需要在系统里允许「安装未知来源应用」
- 更细的移植说明见 [ANDROID-PORT-PLAN.md](ANDROID-PORT-PLAN.md)
