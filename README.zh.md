# DeepSeek Harness QQBot

中文 | [English](README.md)

这是一个树外 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 通道插件，通过 QQ 官方 Gateway 把 QQ 智能机器人连接到可持久化的 Harness agent。

## 功能

- 使用官方 `@tencent-connect/qqbot-nodejs` SDK
- 支持 QQ 私聊和群聊文本收发
- 接收 PNG、JPEG、WebP、GIF 图片并保存为 Harness 持久附件
- 当前模型不支持图片输入时自动降级为文本元数据，不让整轮失败
- 发送 agent 生成的文本和图片
- 每个私聊或群聊对应一个独立、可恢复的 Harness 会话
- 同会话消息串行处理、消息排重、发送重试和超时保护
- 私聊/群聊可分别配置开放、白名单或禁用
- 内置 `/bot-ping`、`/bot-image-test`、`/bot-help`、`/bot-status`、`/bot-cancel`
- Secret 通过 Harness 凭据服务解析，不进入插件配置

## 环境要求

- Node.js 22.19 或更高版本
- pnpm 11
- DeepSeek Harness 0.1.0-rc.6 或更高版本
- 已开启私聊和/或群聊消息事件的 QQ 机器人 AppID、AppSecret

## 安装

从 GitHub 安装到 web profile：

```sh
pnpm dsh plugin --profile web add github:sliverp/DeepSeek-harness-qqbot
```

从本地检出安装：

```sh
pnpm dsh plugin --profile web add /absolute/path/to/DeepSeek-harness-qqbot
```

## 配置

AppID 由启动环境提供，AppSecret 保存到 `QQBOT_APP_SECRET` 凭据引用。开发时也可以直接通过环境变量注入：

```sh
export QQBOT_APP_ID='your-app-id'
export QQBOT_APP_SECRET='your-app-secret'
pnpm dsh --profile web
```

组合包会读取 `QQBOT_APP_ID`，通过 `ctx.credentials` 解析 `QQBOT_APP_SECRET`，并默认让 agent 使用启动目录作为工作目录。可以用 `DSH_QQBOT_CWD` 覆盖工作目录。

长期使用时，建议把 `QQBOT_APP_ID` 放到 `~/.dsh/.env`，并通过 Harness 凭据设置界面保存 `QQBOT_APP_SECRET`。不要把任何真实凭据提交到 Git。

如需修改权限策略或限制，在 `~/.dsh/profiles/web/cordis.patch.yml` 覆盖该插件行：

```yaml
- id: qqbot-channel
  name: deepseek-harness-qqbot
  config:
    appId: !!js process.env.QQBOT_APP_ID
    appSecretRef: QQBOT_APP_SECRET
    cwd: !!js process.env.DSH_QQBOT_CWD ?? process.cwd()
    c2cPolicy: allowlist
    c2cAllowFrom: [你的用户-openid]
    groupPolicy: open
    requireMentionInGroup: true
    imageInputMode: auto
```

`imageInputMode` 默认为 `auto`：支持视觉的模型会收到持久图片块；纯文本模型会收到图片元数据和临时来源 URL，避免整轮失败。只有确认模型支持图片时才使用 `always`；使用 `never` 可强制文本降级。

## 验证

日志出现 `QQ Gateway connected` 后，在 QQ 中向机器人发送 `/bot-ping`，应收到：

```text
pong — DeepSeek Harness QQBot 已连接。
```

然后发送普通文本或图片。插件会把消息追加到对应的 Harness 持久会话，并把当前默认模型的回复发回 QQ。

发送 `/bot-image-test` 可以直接验证 QQ 官方图片上传和图片出站接口，不依赖模型生成图片。机器人应先发送一张蓝色 PNG，再回复发送成功。

## 开发

```sh
pnpm install
pnpm run check
```

## 许可证

MIT
