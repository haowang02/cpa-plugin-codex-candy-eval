<div align="center">
  <h1>Codex 降智测试（CLIProxyAPI 插件）</h1>
  <p>在 <a href="https://github.com/router-for-me/CLIProxyAPI">CLIProxyAPI</a>（CPA）管理面板中批量测试 Codex 账号，排查降智路由和账号风控。</p>
  <p>
    <a href="https://github.com/haowang02/cpa-plugin-codex-candy-eval/releases/latest"><img src="https://img.shields.io/github/v/release/haowang02/cpa-plugin-codex-candy-eval?label=release" alt="最新版本"></a>
    <a href="https://github.com/haowang02/cpa-plugin-codex-candy-eval/releases"><img src="https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/haowang02/cpa-plugin-codex-candy-eval/badges/downloads.json" alt="插件下载量"></a>
    <img src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-blue" alt="支持 Windows、macOS 和 Linux">
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT 许可证"></a>
  </p>
</div>

## 测试一览

| 测试项目 | 测试内容 | 每个凭证的请求次数 | 单次请求时限 |
| --- | --- | --- | --- |
| [糖果题](#糖果题) | 用一道逻辑题测试模型的推理能力 | 1–10 次 | 10 分钟 |
| [指纹检测](#指纹检测) | 检查回答特征是否与所选模型相符 | 3 次 | 3 分钟 |
| [音频检测](#音频检测) | 检查实际响应的模型能否听到音频 | 1 次 | 3 分钟 |
| [画鹈鹕](#画鹈鹕) | 测试模型按要求绘图和制作动画的能力 | 1 次 | 10 分钟 |
| [SIWC 检测](#siwc-检测) | 检查账号通过 SIWC 调用模型时是否受限 | 1 次简短请求 | 1 分钟 |

表中次数不含重试。除 SIWC 检测外，每次请求的输入量约为 1.1 万 Token。

<details>
<summary>重试规则</summary>

遇到临时故障或无效回答时，插件最多重试 2 次。SIWC 检测和音频检测不重试。凭证冷却、额度用尽或糖果题答错时也不重试。

耗时和 Token 用量包含重试。CPA 自身的重试次数由其配置决定。

</details>

<img src="docs/images/example.png" alt="Codex 降智测试插件界面" width="100%" />

## 安装

需要 CPA [v8.0.37](https://github.com/router-for-me/CLIProxyAPI/releases/tag/v8.0.37) 或更高版本。

在 CPA 管理面板（CPAMC、CPAMP 或 [Oh My CPA](https://github.com/WizisCool/oh-my-cpa)）的插件商店中搜索并安装 `cpa-codex-candy-eval`，然后从左侧菜单打开「Codex 降智测试」。

<details>
<summary>用脚本安装或手动下载</summary>

进入 CPA 工作目录，用以下任一方式安装插件。

### 用脚本安装

**macOS 和 Linux（x64、ARM64）**

```sh
curl -fsSL https://raw.githubusercontent.com/haowang02/cpa-plugin-codex-candy-eval/main/install.sh | sh
```

**Windows（仅 x64）**

停止 CPA 后，在 PowerShell 中运行以下命令。

```powershell
irm https://raw.githubusercontent.com/haowang02/cpa-plugin-codex-candy-eval/main/install.ps1 | iex
```

### 手动下载

从 [Releases](https://github.com/haowang02/cpa-plugin-codex-candy-eval/releases/latest) 下载适合当前系统和架构的压缩包。将解压出的插件文件重命名为 `cpa-codex-candy-eval-v<版本号>.<扩展名>`，放到 `plugins/<系统>/<架构>/` 目录。

例如，在 Linux x64 上安装 v0.4.11 时，选择文件名含 `linux_amd64` 的压缩包，最终文件路径为 `plugins/linux/amd64/cpa-codex-candy-eval-v0.4.11.so`。

### 启用插件

将以下配置合并到 CPA 的 `config.yaml` 中，保存后启动或重启 CPA。

```yaml
plugins:
  enabled: true
  dir: "plugins"
  configs:
    cpa-codex-candy-eval:
      enabled: true
```

</details>

## 使用方法

凭证列表默认显示「认证文件 · codex」。在「凭证」右侧选择「全部凭证」可查看其他提供商的凭证。SIWC 检测仅支持 Codex 认证文件。

选好模型，点击凭证旁的「测试」即可。批量测试时，勾选凭证后点击「测试所选」。未勾选时，「测试全部」会测试当前筛选结果中的所有可用凭证。

### 糖果题

「每凭证次数」可设为 1–10 次。推理强度选 `none` 时由 CPA 决定。

回答中出现独立的数字 **21** 即判为答对。正确率只统计当前模型和推理强度下的答对、答错记录。

### 指纹检测

插件让模型生成 3 组数字，再与参考库比对，找出最接近的模型及其所属家族。「每凭证并发」可设为 1–3，控制每个凭证同时发送的请求数。

展开凭证，点击「查看详情」可查看每道题的回答和候选模型排名。

- 3 条回答都有效且无完全重复序列时，显示排名和归因概率。
- 只有 1–2 条有效，或检测到完全重复序列时，只显示排名。
- 若结果为「不像语言模型回答」，则不生成排名。

归因概率只在参考库内计算，无法据此确认实际调用的模型。

<details>
<summary>模型名称不同但判为一致的情况</summary>

模型名称的对应关系更新后，历史记录保留测试时的判定。

| 测试模型 | 视为一致的归因结果 |
| --- | --- |
| `gpt-6.1-sol` | `gpt-6-astra/6.1-sol` |
| `deepseek-flash` | `deepseek-v4.1-flash-1214` |

</details>

### 音频检测

插件向所选模型发送一段长短不一的蜂鸣，让模型写出长短顺序。GPT 模型中只有 `gpt-6.3-astra` 支持音频输入，因此默认选中它。使用别名或想测试其他模型时，可自行选择。

| 结果 | 含义 |
| --- | --- |
| 听到音频 | 模型写出了听到的长短音，个别数错也算听到 |
| 不支持音频 | 上游返回「Audio input is not supported by this model.」，拒绝了音频输入 |
| 没听到 | 请求成功，但模型没有写出长短音，展开凭证可查看回答 |

### 画鹈鹕

- **原版**让模型制作一段鹈鹕骑自行车的动画。点击缩略图可放大播放。
- **多合一版**要求模型把多个细节画在同一张图里。鹈鹕在孙悟空驾驶的飞机机翼上骑车，用翅膀托着骑北极熊的秦始皇，还要喊出糖果题的答案。

### SIWC 检测

SIWC 是 Sign in with ChatGPT（使用 ChatGPT 登录）的简称。检测结果可用于排查账号风控。

1. 在 CPA 的「OAuth 登录」中为凭证绑定 SIWC。
2. 在插件的「SIWC 检测」页，为该凭证开启「使用 SIWC」。
3. 选择模型，点击「检测」。

开启「使用 SIWC」后，非 Codex 客户端通过该凭证发送的请求也会使用 SIWC。

检测结果会区分「订阅共享受限」「额度或频率受限」和「认证异常」。若显示「检测未完成」，展开凭证可查看具体原因。

## 历史记录

点击凭证名称可查看历史记录。每个凭证的每项测试保留最近 20 条记录，刷新页面或重启 CPA 后仍可查看。

凭证列表右上角的垃圾桶清空当前测试项目的记录，标签栏右侧的垃圾桶清空所有项目的记录。两种操作都对所有凭证生效，不受筛选条件限制。

## 定时巡检

[定时糖果巡检](docs/inspection.md)需要单独部署。巡检脚本定期用糖果题测试账号，默认跳过已识别的 Free 账号，只记录测试结果和优先级调整建议。

开启自动调整后，同一轮巡检中，正常账号连续答错 3 次就降低优先级，降智账号连续答对 3 次就恢复优先级。调整成功后可通过 ntfy 或 Bark 接收通知。

<details>
<summary>让 AI 助手帮你部署巡检脚本</summary>

将下面的提示词发给 Codex、Claude Code 等 AI 助手。

```text
请按照 https://raw.githubusercontent.com/haowang02/cpa-plugin-codex-candy-eval/main/docs/inspection.md 在本机部署定时糖果巡检。

请先和我确认 CPA 地址、巡检频率、凭证范围、测试模型和推理强度，以及是否自动调整优先级、是否发送通知。其余选项保留默认值。

请告诉我在哪里填写管理密钥和通知凭据，等我在本机填好后，先手动运行一次。确认巡检正常后，再配置定时任务并告诉我日志位置。
```

</details>

## 致谢

- [codex-candy-eval](https://github.com/haowang02/codex-candy-eval)
- [Dubias](https://github.com/Ikaleio/dubias) — 指纹检测所用的数字指纹归因方法与参考库（MIT）
- [LINUX DO](https://linux.do/) — 新的理想型社区
