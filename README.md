# bili-optimize

基于 [`vite-plugin-monkey`](https://github.com/lisonge/vite-plugin-monkey) 构建的 B 站网页端播放优化油猴脚本。

## 功能

- **CDN 选路与卡顿切线**：按优先级排序音视频 CDN 线路，检测分片无进展、低速卡顿、超时或错误时自动切换下一条候选地址，并临时降权近期卡顿节点
- **自定义向前缓冲**：通过油猴菜单设置向前缓冲目标（分钟），触达浏览器 MSE 配额时自动适配安全上限，支持一键恢复播放器默认策略
- **解除 30000 Kbps 测速上限**：绕过播放器 `ThroughputHistory` 的 `3e4` 钳位，使「视频统计信息」显示真实速率

## 安装

推送到 `main` 后，GitHub Actions 会自动构建并将产物发布到 `dist` 分支：

- 直接安装：[`bilibili-optimize.user.js`](https://raw.githubusercontent.com/TnZzZHlp/bili-optimize/dist/bilibili-optimize.user.js)

## 本地开发

```bash
pnpm install
pnpm dev        # 启动 vite-plugin-monkey 开发服务
pnpm typecheck  # TypeScript 类型检查
pnpm build      # 构建 dist/bilibili-optimize.user.js
pnpm test       # 运行 Vitest 集成测试
```
