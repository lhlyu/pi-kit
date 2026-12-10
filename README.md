# @lhlyu/pi-kit

Pi Coding Agent 的模型自动发现、终端状态栏与会话任务看板扩展。

## 功能

- **模型自动发现**：从多个 Provider 获取模型列表，通过原生 `/model` 选择和刷新。
- **终端状态栏**：显示输出速度（TPS）、首 token 耗时（TTFT）和本轮耗时（TS）。
- **会话任务看板**：固定在输入框上方，实时展示当前会话目标、正在运行的工具与后台任务、等待确认状态及最近操作轨迹，支持 `/board` 切换视图。

```text
⚡️ TPS: 50.0 tok/s 🚀 TTFT: 1.23s ⌛️ TS: 2m35s
```

## 安装

需要 Node.js ≥ 22.19.0、Pi Coding Agent ≥ 1.6.0。

```bash
pi install npm:@lhlyu/pi-kit
```

## 使用

状态栏与会话任务看板自动启用，无需配置。各功能可在 `/config` 中单独启停。

如需模型发现，在 `~/.pi/agent/models.json` 中添加 Provider：

```json
{
    "providers": {
        "my-relay": {
            "baseUrl": "https://relay.example.com/v1",
            "apiKey": "$RELAY_API_KEY",
            "api": "openai-completions",
            "discoverModels": true
        }
    }
}
```

设置 `RELAY_API_KEY` 环境变量后，重启 Pi 或执行 `/reload`，再用 `/model` 选择模型。已有缓存时先启动，过期列表在后台刷新。

更多说明：[模型发现配置](docs/model-discovery.md) · [状态栏](docs/status.md) · [会话任务看板](docs/board.md)。
