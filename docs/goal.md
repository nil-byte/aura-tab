对当前 Safari 浏览器插件项目做一次全局架构审查、文件清理、逻辑 bug 修复与状态流转重构。

这是开发阶段项目，不需要保留旧版本兼容、历史迁移、废弃测试、旧 schema、过时 fallback、未来可能用到的扩展点。目标是在保留当前功能和 UI 语义的前提下，让项目更简单、更稳定、更容易继续开发。

## 目标

请从整个项目的全局角度完成以下事情：

1. 清理无用、废弃、过时的测试文件、旧文件、重复资源、重复配置和没有意义的历史残留。
2. 检查并修复当前代码中的明显逻辑 bug、状态流转 bug、自回归问题、重复初始化、重复事件绑定、重复注入、异步乱序和状态覆盖问题。
3. 审查并简化整体架构：删除过度抽象、空壳 wrapper、无用 manager、单调用方 helper、重复 constants、重复 message type、重复 storage key。
4. 梳理 Safari 插件的运行链路，包括 manifest、background、content script、popup/options/new tab、Swift/native handler、storage、UserDefaults/App Group、nativeMessaging。
5. 统一状态真相源，减少重复状态和隐式副作用。
6. 收窄 manifest 权限和 web_accessible_resources，只保留当前功能真实需要的声明。
7. 最终让项目达到：文件干净、模块边界清楚、状态源唯一、消息链路清晰、初始化顺序明确、Safari 生命周期可靠、核心功能无回归。

## 必须先做的全局扫描

在修改任何代码前，先完整扫描项目并建立以下地图：

1. 文件结构地图：

   * manifest.json
   * background / service worker / non-persistent background page
   * content scripts
   * popup / options / new tab / extension pages
   * injected scripts
   * JS / HTML / CSS / 静态资源
   * 测试文件、mock、fixture、snapshot、demo、old、backup、deprecated、temp、copy 文件
   * Swift / SwiftUI / AppKit 代码
   * SafariWebExtensionHandler
   * plist / entitlement / App Group 配置

2. 入口地图：

   * manifest background
   * manifest content_scripts
   * popup/options/new tab HTML script
   * runtime.onMessage
   * tabs.sendMessage
   * storage.onChanged
   * DOMContentLoaded
   * click/input/submit/change 等 DOM 事件
   * nativeMessaging
   * SafariWebExtensionHandler
   * Swift App 入口

3. 调用关系地图：

   * JS import/export
   * HTML script/link 引用
   * CSS class/id/dataset 引用
   * manifest 文件引用
   * message type 的发送方和接收方
   * storage key 的读取方和写入方
   * native 和 JS 的通信路径
   * UserDefaults / App Group key 的读写关系

不要只看局部文件就开始删。必须先理解全局运行链路。

## 模块化审查方式

如果任务较大，请显式使用 subagents 分模块审查，并等待所有 subagent 结果后再统一修改。

建议拆分为：

1. manifest / 权限 / web_accessible_resources 审查
2. background 生命周期与消息路由审查
3. content script 注入、DOM 操作和重复注入审查
4. popup/options/new tab UI 与状态流转审查
5. storage / UserDefaults / App Group 持久化审查
6. nativeMessaging / SafariWebExtensionHandler / Swift 侧审查
7. 测试文件、旧文件、重复资源、CSS/HTML 清理审查
8. 全局逻辑 bug、自回归、异步乱序、重复初始化审查

每个模块输出：

* 当前职责
* 当前入口
* 当前依赖
* 当前状态
* 主要问题
* 可删除内容
* 可合并内容
* 可修复 bug
* 风险点
* 建议改法

主 agent 必须综合所有模块结果后再动手，不要各模块各改各的。

## 文件清理规则

删除满足以下条件的文件：

1. 没有任何 import、manifest、HTML、CSS、Swift、Xcode、test config、package script 引用。
2. 文件名或内容明显属于 old、backup、legacy、deprecated、temp、copy、draft、demo、experiment。
3. 测试的是已经废弃或不存在的功能。
4. mock / fixture / snapshot 对应功能已经不存在。
5. 文件内容与当前实现冲突。
6. 重复验证同一逻辑，没有额外回归价值。
7. 旧迁移、旧兼容、旧 schema、旧 fallback 在当前开发阶段已经不需要。
8. 静态资源、CSS、图片、SVG、字体、JSON 没有当前引用链。

不要删除以下内容：

1. 覆盖当前核心功能路径的测试。
2. 能暴露状态流转、自回归、重复初始化、Safari 生命周期问题的测试。
3. Safari background listener。
4. content script 重复注入 guard。
5. sender/origin/frame 校验。
6. nativeMessaging 必需逻辑。
7. UserDefaults / App Group 共享状态逻辑。
8. 真实错误处理和真实降级逻辑。

如果测试有价值但过时，请重写或合并，不要直接删除。

## 代码审查重点

重点查找并处理：

1. 过度抽象：

   * 无业务增量 wrapper
   * 单调用方 helper
   * 无多实例需求的 class / manager
   * 空 service
   * 无意义 factory
   * 只转发调用的 facade
   * 只为了目录结构存在的 utils

2. 重复内容：

   * 重复 constants
   * 重复 message type
   * 重复 storage key
   * 重复 DOM selector
   * 重复默认配置
   * 重复 CSS 变量
   * 重复初始化逻辑
   * 重复事件绑定
   * JS 侧和 Swift/native 侧表达同一含义但命名不一致的 key

3. 逻辑 bug：

   * DOM 未 ready 就查询
   * init 重复执行
   * listener 重复绑定
   * content script 重复注入
   * popup 打开时重置持久化状态
   * background 依赖长期驻留内存
   * Safari background listener 没有顶层注册
   * sendMessage 发送给不存在的上下文
   * tabs.sendMessage 目标 tab 没有 content script
   * 默认值覆盖真实用户值
   * 旧异步响应覆盖新状态
   * storage.onChanged 和 UI 更新互相触发
   * native 和 JS 双向覆盖状态
   * message type 有发送方无接收方，或有接收方无发送方

4. Safari 特有问题：

   * background 非持久化却依赖全局变量长期保存状态
   * listener 被放进 async init 后面
   * content script 直接向 native app extension 发消息
   * nativeMessaging 权限和实际使用不一致
   * App Group / UserDefaults key 不一致
   * manifest permissions / host permissions / matches 过宽
   * web_accessible_resources 暴露无用资源

## 状态流转重构原则

为每类状态确定唯一真相源：

1. UI 临时状态：DOM class / dataset / form value。
2. 用户设置：browser.storage / UserDefaults / App Group，按项目实际架构选择唯一来源。
3. 跨上下文状态：明确由 background 协调或由持久化存储同步，不要多头写入。
4. content script 注入状态：页面 DOM guard。
5. background 内存：只允许作为短生命周期缓存，不允许作为长期可靠状态。
6. native 与 JS 共享状态：明确谁是写入方、谁是读取方、谁负责同步。

处理顺序：

1. 删除重复状态。
2. 确定唯一真相源。
3. 减少状态写入口。
4. 切断循环监听。
5. 合并重复初始化。
6. 删除旧 fallback。
7. 对异步请求增加必要的请求序号、时间戳或版本检查，防止旧响应覆盖新响应。
8. 对跨上下文同步建立单向数据流。

## 修改策略

请按以下顺序实际修改：

1. 先输出简短执行计划和风险点。
2. 修复最明显的逻辑 bug。
3. 统一状态真相源。
4. 切断自回归和循环触发路径。
5. 删除无用测试、旧文件、废弃资源。
6. 删除重复代码、重复配置、重复 constants。
7. 删除过度抽象和空壳封装。
8. 合并单调用方小文件，但不要合并不同运行上下文。
9. 清理 manifest 权限和 web_accessible_resources。
10. 清理 CSS / HTML / 静态资源引用。
11. 运行验证。
12. 输出最终总结。

## 约束

必须遵守：

1. 不改变当前用户可见功能。
2. 不改变当前 UI 视觉风格，除非是在修复明确 UI 状态 bug。
3. 不新增依赖。
4. 不引入 React / Vue / Svelte 等框架。
5. 不引入新的复杂构建层。
6. 不保留旧版本兼容代码。
7. 不保留未来可能用到的空接口。
8. 不为了文件数少而合并不同运行上下文。
9. 不为了代码行数少而破坏 Safari 生命周期。
10. 不删除安全校验。
11. 不删除真实错误处理。
12. 不删除 content script 重复注入 guard。
13. 不删除 nativeMessaging 调用但忘记清理权限，或删除权限但保留调用。
14. 不在没有引用证据时删除疑似仍在使用的文件。
15. 不只输出建议，必须实际修改代码。
16. 不声称验证通过但没有运行验证。

## 删除证据要求

删除任何文件、测试、函数、变量、class、权限、资源前，必须至少满足一种证据：

1. 全局搜索没有引用。
2. import graph 没有调用方。
3. HTML / manifest / CSS / JS / Swift 没有引用链。
4. package.json / test config / Xcode scheme 没有引用该测试。
5. 测试覆盖的功能已经不存在。
6. 文件内容与当前实现冲突。
7. 只有一个调用方，且内联后更短更清楚。
8. 权限在代码中找不到对应 API 使用点。
9. 资源没有被任何当前入口访问。
10. 文件名或注释明确显示为 old / backup / deprecated / temp / copy，且没有当前引用。

禁止凭感觉删除。

## 验证要求

修改后尽量执行：

1. npm run lint
2. npm run test
3. npm run build
4. Xcode build
5. Safari 插件加载
6. popup/options/new tab 打开
7. content script 注入
8. content script 重复注入验证
9. background message 接收
10. nativeMessaging 测试
11. storage / UserDefaults / App Group 读写
12. 核心功能手动测试
13. 状态流转回归测试

如果某些命令不存在或无法执行，必须明确写“未执行”和原因。

## 停止条件

当以下条件都满足时停止：

1. 明确无引用的旧文件、废弃测试、重复资源已经删除或说明保留原因。
2. 明显逻辑 bug、状态流转问题、自回归路径已经修复或列为风险。
3. manifest 权限和资源暴露已审计。
4. 没有新增依赖。
5. 没有改变核心功能和 UI 语义。
6. 能执行的验证已经执行。
7. 不能执行的验证已经说明原因。
8. 最终总结列出改动、删除、保留、风险和验证结果。

## 最终输出格式

请最终输出：

1. 全局结论：

   * 当前项目主要问题属于哪类：文件历史残留、测试过时、状态源混乱、初始化重复、消息链路混乱、Safari 生命周期问题、native/JS 同步问题、manifest 权限问题、架构过度抽象、代码重复、逻辑 bug。

2. 文件清理结果：

| 类型 | 文件/路径 | 处理动作 | 原因 | 证据 |
| -- | ----- | ---- | -- | -- |

3. 代码问题清单：

| 问题 | 涉及文件 | 根因 | 修复方式 | 验证方式 |
| -- | ---- | -- | ---- | ---- |

4. 架构调整清单：

| 模块 | 原问题 | 调整方式 | 为什么更简单 |
| -- | --- | ---- | ------ |

5. 状态流转调整：

   * 原来有哪些重复状态。
   * 哪个状态源被确定为唯一真相源。
   * 哪些写入口被删除。
   * 哪些循环触发被切断。
   * 哪些初始化逻辑被合并。

6. manifest / 权限审计：

| 权限/配置 | 保留/删除/修改 | 对应代码位置 | 原因 |
| ----- | -------- | ------ | -- |

7. 删除清单：

| 类型 | 名称/路径 | 删除原因 | 证据 |
| -- | ----- | ---- | -- |

8. 保留清单：

| 名称/路径 | 保留原因 | 风险 |
| ----- | ---- | -- |

9. 验证结果：

| 验证项                            | 结果 | 说明 |
| ------------------------------ | -- | -- |
| npm lint                       |    |    |
| npm test                       |    |    |
| npm build                      |    |    |
| Xcode build                    |    |    |
| Safari 插件加载                    |    |    |
| popup/options/new tab          |    |    |
| content script 注入              |    |    |
| background message             |    |    |
| nativeMessaging                |    |    |
| storage/UserDefaults/App Group |    |    |
| 核心功能路径                         |    |    |
| 状态回归测试                         |    |    |