# 等高线工坊 (Contour Map Studio)

一款纯前端、零依赖的在线等高线地图制作工具。支持手绘、程序化地形生成、洋流与气候联动模拟，可一键部署到 Netlify / GitHub Pages。

## ✨ 特性

- 🎨 **两种创作模式**：手绘笔刷（增减高度）+ 5 种程序化生成（岛屿/大陆/群岛/山地/**全球大陆**）
- 🌍 **全球大陆模式**：经度无缝环绕、多块大陆、极地冰盖、板块山系，模拟地球地貌
- 🌊 **洋流/风场联动**：实时风驱洋流、科里奥利力、海岸阻挡、冷暖流温度异常
- 🌦️ **气候模拟**：温度（纬度+海拔+洋流异常）、降水（蒸发输送+地形抬升+雨影）、简化柯本分类
- 📱 **移动端友好**：触控笔刷、手势缩放、底部面板
- 🎛️ **Google 风格 UI**：Material 设计、底栏弹出设置、双指手势提示
- 🔄 **完整撤销/重做**：地形、风场、洋流、赤道、箭头、涡旋全图层支持
- 📦 **单文件构建**：`index.html` 单文件即可运行，零部署成本

## 🚀 快速开始

### 本地预览

```bash
# 进入项目目录
cd contour-map-studio   # 或直接在 workspace 根目录

# 启动任意 HTTP 服务器
python3 -m http.server 8090
# 然后访问 http://localhost:8090
```

### 开发（修改源码）

```bash
# 源码位于 src/ 目录
# 修改 src/app.js / src/layers.js / src/style.css / src/index.html
# 然后执行构建
node build-single.mjs
# 构建产物：根目录 index.html（单文件）
```

### 生成地形

1. 点击顶栏 **「生成地形」** 按钮
2. 选择地貌类型（岛屿/大陆/群岛/山地/**全球大陆**）
3. 调整海洋占比、地形起伏、特征尺度
4. 点击 **「生成」**

## 📦 部署

### Netlify（推荐）

**方式 1：拖拽部署**

1. 访问 https://app.netlify.com/drop
2. 把整个项目文件夹拖进浏览器
3. 几秒后获得公开 URL

**方式 2：Git 持续部署**

1. 将代码推送到 GitHub
2. Netlify → Add new site → Import from Git
3. 构建命令留空，发布目录设为 `/`
4. 每次 `git push` 自动重新发布

### GitHub Pages

1. 将代码推送到 GitHub 仓库
2. Settings → Pages → Source: `main` / `/ (root)`
3. 访问 `https://<username>.github.io/<repo>/`

## 🏗️ 构建脚本

```bash
node build-single.mjs
```

从 `src/` 目录读取源码，内联 CSS 和 JS，输出根目录 `index.html`（单文件约 120KB）。

## 📁 项目结构

```
.
├── index.html          # 构建产物（单文件，部署用）
├── src/                # 源码
│   ├── app.js         # 核心逻辑、地形生成、渲染
│   ├── layers.js      # 赤道/风场/洋流/气候图层引擎
│   ├── style.css      # 样式（Material Design）
│   ├── history.js     # 撤销/重做
│   └── index.html     # 源 HTML 模板
├── build-single.mjs   # 单文件构建脚本
├── netlify.toml       # Netlify 配置
└── README.md
```

## 📜 许可

MIT License
