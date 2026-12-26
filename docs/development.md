# FduNav 开发文档

## 1. 常用命令

### 1.1 安装环境

```bash
npm install
npx install-electron
```

### 1.2 启动应用

```bash
npm run dev
```

### 1.3 构建安装包

```bash
npm run build:win
```

## 2. 开发约定

### 2.1 命名规范

- React 组件、类、类型使用 `PascalCase`；函数、变量、属性使用 `camelCase`。
- 非 React 组件文件名使用 `kebab-case`; React 组件文件名使用 `PascalCase`。
- IPC 通道使用 `domain:action`。
- 数据库字段使用 `snake_case`，代码中的对象属性使用 `camelCase`，查询时通过 `AS` 转换。

### 2.2 分层职责

- `src/main`：Electron 主进程，负责数据库、网络、认证、文件、系统能力和 IPC。
- `src/preload`：Electron 预加载脚本，负责暴露基于 `contextBridge` 的安全桥接 API。
- `src/renderer`：React 渲染进程，负责界面和交互。
- `src/shared`：跨进程共享模块，负责提供类型、常量、纯函数和校验逻辑。

### 2.3 新增功能标准路径

1. 在 `src/shared` 定义类型和校验函数。
2. 在 `src/main` 实现业务逻辑和 IPC。
3. 在 `src/preload` 暴露最小 API。
4. 在 `src/renderer` 使用 API。

### 2.4 校园访问

桌面端 API 2 插件可以在清单中声明可选的 `campusAccess` 数组。旧版主程序可能忽略该字段。插件需检查主程序返回的清单，再调用会话接口。启用时主程序列出权限，新增权限的市场更新需要重新启用。仅插件界面能调用以下接口，插件后台和 CLI 不提供直接入口。

| 声明 | 接口 | 范围 |
| --- | --- | --- |
| `read` | `ctx.sessions.fetch({campus: true, auth: 'fudan-uis', url, ...})` | 仅接受[校方只读请求清单](../src/main/campus-policy.ts)中的地址和字段。宿主处理登录、校园卡校验和当前账号的教务查询范围。 |
| `vpn` | `ctx.sessions.campusVpn(command)` | [命令与状态](../src/shared/plugin-access.ts)包含设置模式、登录、检测、社区分流开关和断开。切换账号、停用管理插件或退出时销毁临时会话。 |

请在学校认证窗口使用与主程序一致的复旦账号。仅本应用模式要求已接入的校园查询使用复旦 WebVPN。自动模式仅在特定连接失败时切换，内网专用资源优先走网关。插件市场、普通网页和系统代理保持原有连接。勾选社区分流后，第三方旦挞登录信息、令牌、帖子、图片及课评会经过校方网关。管理插件应允许用户在登录前关闭该选项。

在主程序根目录运行 `node --test tests/vpn*.test.mjs` 验证分流、身份隔离、失败处理和本机 Electron 回环。用模拟数据执行测试，不需真实校园账号。

## 3. 发布插件

1. 在 GitHub 仓库根目录放置 `plugin.json`，其中 `id` 与插件信息一致。
2. 将 `plugin.json`、入口 HTML 和静态资源打包为 `package.zip`。
3. 创建 GitHub Release，上传资产 `package.zip` 并发布为最新正式版。
4. 在 `plugins.json` 添加插件信息，并更新 `updatedAt`：

```json
{
  "id": "com.example.plugin",
  "name": "插件名称",
  "description": "插件简介",
  "repo": "https://github.com/owner/repo"
}
```

5. 修改 `plugins.json` 并提交 Pull Request。
6. 使用[插件发布](https://github.com/CPJiNan/FduNav-Desktop/issues/new?template=plugin_publish.yml)模板提交 Issue 并等待审核。
