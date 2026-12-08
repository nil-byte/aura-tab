<p align="center">
  <img src="docs/images/icon128.png" alt="" width="80" height="80">
</p>

<h1 align="center">Aura Tab</h1>

<p align="center">A customizable new tab for Chrome, Edge, and Safari, with rotating wallpapers and a Dock for your favorite sites.</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/aura-tab/adeamimoopnlcflnpjgcfmebboajlkja"><img src="docs/images/browsers/chrome.svg" alt="Chrome Web Store" width="120" height="36"></a>
  <a href="https://microsoftedge.microsoft.com/addons/detail/aura-tab/heccjkmjemdkimagopaefompblcpebhb"><img src="docs/images/browsers/edge.svg" alt="Microsoft Edge Add-ons" width="120" height="36"></a>
  <a href="https://apps.apple.com/app/id6776296610"><img src="docs/images/browsers/safari.svg" alt="Safari for Mac" width="120" height="36"></a>
</p>

<p align="center">
  <a href="https://github.com/nil-byte/aura-tab/stargazers"><img src="https://img.shields.io/github/stars/nil-byte/aura-tab?logo=github&amp;label=Stars&amp;color=dbab35" alt="GitHub stars"></a>
  <a href="https://github.com/nil-byte/aura-tab/releases"><img src="https://img.shields.io/github/downloads/nil-byte/aura-tab/total?label=Downloads&amp;color=238636" alt="GitHub release downloads"></a>
  <a href="https://github.com/nil-byte/aura-tab/releases/latest"><img src="https://img.shields.io/github/v/release/nil-byte/aura-tab?label=release" alt="Latest GitHub release"></a>
  <a href="https://github.com/nil-byte/aura-tab/actions/workflows/ci.yml"><img src="https://github.com/nil-byte/aura-tab/actions/workflows/ci.yml/badge.svg" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#features">Features</a> · <a href="#development">Development</a> · <a href="#中文">中文</a>
</p>

![Aura Tab new tab with a mountain wallpaper, a clock, and the shortcut Dock](docs/images/desktop.jpg)

## Install

| Browser | Where to get Aura Tab |
| --- | --- |
| Chrome | [Chrome Web Store](https://chromewebstore.google.com/detail/aura-tab/adeamimoopnlcflnpjgcfmebboajlkja) |
| Edge | [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/aura-tab/heccjkmjemdkimagopaefompblcpebhb) |
| Safari | [Mac App Store](https://apps.apple.com/app/id6776296610) · macOS 15.7 or later |

<details>
<summary>Load the GitHub release in Chrome or Edge</summary>

1. Download `aura-tab-v*.zip` from the assets on the [latest release](https://github.com/nil-byte/aura-tab/releases/latest) and unzip it.
2. Go to `chrome://extensions` in Chrome or `edge://extensions` in Edge and turn on **Developer mode**.
3. Select **Load unpacked** and choose the folder containing `manifest.json`.
4. Open a new tab.

</details>

## Features

- 🎨 **Smart Backgrounds**: Auto-crop based on screen size with focal point detection, smart aspect ratio adaptation
- 🖼️ **Multiple Sources**: Support for local files, Unsplash, Pixabay, and Pexels with configurable rotation
- 🔗 **Quick Links Manager**: Folder support, drag-and-drop sorting, instant search, pagination, and pin to dock
- 📑 **Bookmark Import**: One-click import from Chrome bookmarks with automatic deduplication
- 🎬 **Smooth Transitions**: Beautiful fade animations when switching backgrounds with configurable interval
- 🌐 **i18n Support**: Full Chinese (Simplified/Traditional) and English localization
- ⚡ **Performance First**: First Paint optimization, background caching with TTL, lazy loading
- 📱 **Responsive Design**: Adapts to different screen sizes, densities, and orientations
- 🔒 **Privacy Focused**: WebDAV backup support for Nutstore, Synology NAS, etc., no data collection
- 🖼️ **Immersive Photo Viewer**: Fullscreen browsing with keyboard navigation and EXIF display
- ⚙️ **Flexible Settings**: Background blur effects, clock styles, search engine customization
- 📦 **Launchpad Mode**: macOS-style application launcher with folder organization
- 🔄 **Auto-refresh**: Configurable background refresh with warmup cache strategy

## Screenshots

### Launchpad

![Launchpad with a searchable grid of site shortcuts](docs/images/launchpad.jpg)

### Search

![Search panel with the available search engines](docs/images/search.jpg)

### Photo Viewer

![Photo viewer with a gallery and wallpaper controls](docs/images/photo.jpg)

### Settings

![Settings window with appearance, Dock, language, and data preferences](docs/images/setting.jpg)

<details>
<summary>Another wallpaper and Dock layout</summary>

![Aura Tab with a snowy mountain wallpaper and a compact shortcut Dock](docs/images/dock.png)

</details>

## Development

### Prerequisites

- Node.js 20.19+
- npm or pnpm

### Setup

```bash
# Clone the repository
git clone https://github.com/nil-byte/aura-tab.git
cd aura-tab

# Install dependencies
npm install

# Run tests
npm test

# Run tests with coverage
npm run test:coverage

# Run tests in watch mode
npm run test:watch
```

### Chromium and Safari builds

Chrome and Edge share the Chromium build. Safari uses the same source tree with its own manifest and browser services.
`scripts/platform/target.js` selects the runtime platform. The checkout defaults to Chrome and can be loaded unpacked there.

```bash
# Chrome Web Store zip (built from dist/chrome)
./package_extension.sh

# Safari web extension resources → dist/safari
npm run build:safari

# Safari app via Xcode (runs build:safari first, then xcodebuild)
./tools/build_safari.sh
```

Platform differences live behind `scripts/platform/browser-services.js`:

- **Storage**: Chrome keeps its flat keys and quick-link chunk sets; Safari stores sharded
  documents (`scripts/platform/storage-model.js`). Neither format is migrated.
- **Chrome only**: bookmark import/export, offscreen favicon discovery, native default search.
- **Safari only**: toolbar button opens a new Aura Tab page; background refresh is handed off through storage.

Tests run as two Vitest projects: `tests/` (Chrome) and `tests/safari/` (Safari).

`npm run playground` serves the Chrome build with an in-memory stand-in for the extension APIs
at http://localhost:5178/newtab.html, for checking visuals and animation performance in any browser.

### Project Structure

```
Aura-Tab/
├── scripts/
│   ├── boot/           # First paint optimization
│   ├── domains/        # Feature modules (DDD architecture)
│   │   ├── backgrounds/    # Background system
│   │   ├── quicklinks/     # Quick links & launchpad
│   │   ├── settings/       # Settings window
│   │   ├── bookmarks/      # Bookmark import/export
│   │   ├── photos/         # Immersive photo viewer
│   │   └── changelog/      # Version changelog
│   ├── platform/       # Platform abstractions
│   └── shared/         # Shared utilities
├── tests/              # Chrome tests (Vitest)
│   └── safari/         # Safari tests (Vitest)
├── safari/             # Xcode project and App Store metadata
├── tools/              # Build scripts (dist/chrome, dist/safari)
├── styles/             # CSS styles
├── assets/             # Icons, backgrounds
└── _locales/           # Manifest strings (UI strings: scripts/platform/locales)
```

### Architecture

This project follows **Domain-Driven Design (DDD)** principles:

- **Domain Layer**: Business logic organized by feature domains
- **Platform Layer**: Abstracted storage, lifecycle, and messaging
- **Shared Layer**: Common utilities and helpers

## Contributing

We welcome contributions! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## Changelog

See [assets/changelog.json](assets/changelog.json) (Chrome) and [assets/changelog.safari.json](assets/changelog.safari.json) (Safari) for detailed version history.

## License

This project is licensed under the MIT License - see [LICENSE](LICENSE) for details.

## Acknowledgments

This project uses the following open-source libraries:

- [Interact.js](https://interactjs.io) - Drag and drop, resizing and multi-touch gestures
- [SortableJS](https://sortablejs.github.io/Sortable) - Reorderable drag-and-drop lists
- [fflate](https://github.com/101arrowz/fflate) - High performance compression library

Browser icons from [Browser Logos](https://github.com/alrra/browser-logos) under the [MIT license](docs/images/browsers/LICENSE.txt).

Background image sources:

- [Unsplash](https://unsplash.com) - Beautiful free photos
- [Pixabay](https://pixabay.com) - Free images and videos
- [Pexels](https://pexels.com) - Free stock photos

---

## 中文

Aura Tab 是为 Chrome、Edge 和 Safari 打造的可自定义新标签页，支持壁纸轮播，也可以把常用网站固定到 Dock。

### 安装

| 浏览器 | 安装方式 |
| --- | --- |
| Chrome | [Chrome 网上应用店](https://chromewebstore.google.com/detail/aura-tab/adeamimoopnlcflnpjgcfmebboajlkja) |
| Edge | [Microsoft Edge 加载项](https://microsoftedge.microsoft.com/addons/detail/aura-tab/heccjkmjemdkimagopaefompblcpebhb) |
| Safari | [Mac App Store](https://apps.apple.com/cn/app/id6776296610) · 需要 macOS 15.7 或更高版本 |

<details>
<summary>在 Chrome 或 Edge 中手动安装</summary>

1. 从[最新发布页](https://github.com/nil-byte/aura-tab/releases/latest)的 Assets 列表下载 `aura-tab-v*.zip`，然后解压。
2. 在 Chrome 中打开 `chrome://extensions`，或在 Edge 中打开 `edge://extensions`，开启「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择包含 `manifest.json` 的文件夹。
4. 打开新标签页。

</details>

### 功能特性

- 🎨 **智能背景系统**：根据屏幕尺寸自动裁剪、焦点检测、智能宽高比适配
- 🖼️ **多源支持**：本地文件、Unsplash、Pixabay、Pexels，可配置轮播
- 🔗 **快速链接管理器**：文件夹支持、拖拽排序、即时搜索、分页、固定到 Dock
- 📑 **书签导入**：一键从 Chrome 书签导入，自动去重
- 🎬 **平滑过渡动画**：切换背景时淡入淡出，可配置切换间隔
- 🌐 **国际化**：完整的中英文（简/繁）支持
- ⚡ **性能优先**：首屏优化、背景缓存、TTL 管理、懒加载
- 📱 **响应式设计**：适配不同屏幕尺寸、密度和方向
- 🔒 **隐私保护**：支持 WebDAV 备份（坚果云、群晖等），不收集任何数据
- 🖼️ **沉浸式照片查看器**：全屏浏览、键盘导航、EXIF 信息显示
- ⚙️ **灵活设置**：背景模糊效果、时钟样式、搜索引擎自定义
- 📦 **启动台模式**：macOS 风格的应用启动器，支持文件夹组织
- 🔄 **自动刷新**：可配置的背景刷新，预热缓存策略

### 感谢

如果这个项目对你有帮助，请给个 ⭐ Star！

欢迎通过以下方式支持项目：
- 在 [Chrome Web Store](https://chromewebstore.google.com/detail/adeamimoopnlcflnpjgcfmebboajlkja) 留下评价
- 向朋友推荐
- 提交 Issue 或 Pull Request
