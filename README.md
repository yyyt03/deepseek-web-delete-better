# DeepSeek 对话批量删除助手

这是一个用于 DeepSeek 网页端的 Tampermonkey / 油猴脚本，用来批量选择并删除侧边栏里的历史对话。

脚本会在 DeepSeek 侧栏增加一个“删除对话”入口。进入选择模式后，可以单选、全选、拖拽连续选择多个对话，并在二次确认后逐个调用 DeepSeek 网页端删除接口。

## 功能

- 在 DeepSeek 网页端侧栏显示“删除对话”按钮
- 支持点击选择多个历史对话
- 支持拖拽连续选择
- 支持全选 / 取消全选当前可见对话
- 删除前弹出确认框，避免误删
- 删除过程中显示进度
- 删除当前正在打开的对话后自动回到 DeepSeek 首页

## 安装

1. 安装浏览器扩展 Tampermonkey、Violentmonkey 或其他油猴脚本管理器。
2. 新建一个用户脚本。
3. 复制 `deepseek-delete-web.js` 的全部内容并粘贴进去。
4. 保存脚本。
5. 打开或刷新 `https://chat.deepseek.com/`。

脚本匹配规则：

```js
// @match        https://chat.deepseek.com/*
// @grant        none
// @run-at       document-start
```

## 使用方法

1. 打开 DeepSeek 网页端。
2. 点击侧栏里的“删除对话”按钮，或按 `Ctrl+D` / `Cmd+D` 进入选择模式。
3. 勾选要删除的对话，也可以拖拽连续选择。
4. 点击“删除选中”，或按 `Delete` 键。
5. 在确认框中确认删除。

快捷键：

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl+D` / `Cmd+D` | 进入或退出选择模式 |
| `Ctrl+A` / `Cmd+A` | 在选择模式下全选当前可见对话 |
| `Escape` | 退出选择模式 |
| `Delete` | 删除已选对话 |

## 注意事项

- 删除操作不可恢复，请确认选择正确后再删除。
- 脚本依赖 DeepSeek 当前网页结构和内部接口，如果 DeepSeek 更新页面或接口，脚本可能失效。
- 脚本会复用 DeepSeek 网页端已有登录态和接口请求头，不会要求你输入账号密码。
- 如果删除失败，可以刷新 DeepSeek 页面后重试。

## 兼容性

当前脚本面向 DeepSeek 网页端：

```text
https://chat.deepseek.com/
```

删除接口基于 DeepSeek 网页端当前行为：

```text
POST /api/v0/chat_session/delete
```

如果 DeepSeek 后续调整接口、路由或侧栏 DOM 结构，需要同步更新脚本。

## 免责声明

本脚本只是网页端辅助工具。使用前请自行确认风险，因误删对话或 DeepSeek 页面变更导致的问题由使用者自行承担。
