# nex-phi-core

一个完全从零净室重写、基于 **WebGL2 + Canvas2D HUD** 的网页端类 Phigros 谱面引擎，采用 **MIT License** 开源发布，不依赖任何三方代码或第三方转换器包。

> 免责声明：本项目为个人自制非官方音游模拟器/同人作品，与 Pigeon Games 无关，也非商业营利用途。

## 核心特性
- **全浮点 64 位时间与速度积分**：彻底消除 1/32 拍取整碰撞与 float32 累积漂移；完整支持 RPE（100–170+，含多层事件、父子线、扩展缩放/染色/文本/倾斜/GIF、控制曲线、attachUI）、官方 PGS（v1/v3）与 PEC 谱面。
- **WebGL2 批处理渲染管线**：对齐 Phira 架构，单贴图 UV 切片实现零接缝 Hold 头/身/尾，支持超大贴图、GLSL 后处理着色器（`extra.json`）与噪域着色器。
- **Phira 语义判定与输入**：支持多点触控、鼠标与 Phira 风格全屏键盘游玩，精确复现 Perfect/Good/Bad 窗口、Hold 抬手容差、Drag/Flick 提前判定与严格 AP/FC 指示器。
- **完整兼容 RPC 宿主协议**：原生支持 `namespace: 'twphigros'` 嵌入协议，可直接接入现有 `phiplay/ui` 外壳，同时自带基于 MDUI 2 的独立测试页。

> github page 不提供材质包默认使用占位

## 开发与构建
```bash
npm install
npm run typecheck
npm test
npm run build
```
