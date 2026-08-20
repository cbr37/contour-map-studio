# 城镇生成器（City Studio）

一款纯前端、零依赖的在线**城市生成器**：可一键生成内陆 / 沿江 / 沿海城市，自动绘制
等高线图、人口图、交通图。类 Google 地图风格 UI，支持 PC / 移动端，单文件即可部署。

## ✨ 特性

- 🏙️ **三种城市类型**：内陆城市（团块状）、沿江城市（带状多桥）、沿海城市（扇形含港）
- 📐 **四档规模**：小镇 / 中等 / 大 / 特大（4 ~ 400 km²）
- 🗺️ **三种地图图层**：等高线图 / 人口图 / 交通图（无缝切换）
- 🏗️ **高复杂度分区**：商业 / 住宅 / 工业 / 绿地，加权 Voronoi 自然分布
- 🚇 **地铁路网**：1 ~ 5 条线路，沿海 / 沿江含机场、港口
- 🌐 **类 Google 地图 UI**：Material Design 顶栏 + 底栏，浅色 chrome + 深色舞台
- 📦 **单文件部署**：构建后约 ~150 KB，可直接 `file://` 双击运行

## 🚀 快速开始

```bash
cd city-studio
python3 -m http.server 8091
# 浏览器打开 http://localhost:8091
```

构建单文件：

```bash
node build-single.mjs
# 产物：city-studio/index.html（可直接双击打开）
```

## 📁 项目结构

```
city-studio/
├── src/
│   ├── index.html   # HTML 模板
│   ├── style.css    # Material 风格（cs- 前缀）
│   ├── app.js       # 入口与 UI 绑定
│   ├── terrain.js   # 自包含 Perlin + 三类地形
│   ├── city.js      # 道路 / 分区 / 人口 / 地铁
│   ├── layers.js    # 自包含 Marching Squares + 三图层
│   └── history.js   # 撤销 / 重做
├── index.html       # 构建产物
├── build-single.mjs # 单文件构建脚本
├── netlify.toml
└── README.md
```

## 📜 许可

MIT
