# dsh-feishu — 飞书 ⇄ DeepSeek Harness 桥接

通过飞书机器人使用 DSH agent：发消息派任务、看工具进度、收结果。无需公网地址（飞书长连接）。

```
飞书 ──ws── LarkChannel ─┐
                         ├─ feishu-dsh-bridge.mjs（单进程）
dsh --profile acp ─stdio─┘   每个 chat 一个持久会话，跨重启可恢复
```

与 `~/codes/bridge` 的关系：沿用其"每项目一个飞书 bot"的配置风格和消息处理思路，
但后端从 Claude CLI 换成 DSH 的 **ACP** profile（标准 Agent Client Protocol，
自带 cancel / resume / 切模型 / 权限请求）。

## 前置

- DSH `0.2.2-rc.5`（`dshBin` 指向其 `lib/bin.js`）
- `~/.dsh/profiles/web/cordis.patch.yml` 已配好 provider 与默认模型（桥接会跟随它）
- 飞书自建应用，开启"长连接接收事件"，bot 能力已发布
- Node ≥ 20

## 安装

```sh
cd ~/codes/dsh-feishu && npm install
mkdir -p ~/.dsh-feishu && cp config.example.json ~/.dsh-feishu/config.json   # 然后编辑
node feishu-dsh-bridge.mjs   # 前台试跑
# 不需要单独配 API key：acp profile 挂了 dsh-credentials-local，
# 凭据直接读 ~/.dsh/.credentials.yaml（与 Web GUI 同一份）。
```

systemd 用户服务：`~/.config/systemd/user/dsh-feishu.service`（本机已装，见 AGENTS.md）。

## 配置 `~/.dsh-feishu/config.json`

```json
{
  "projects": {
    "linxiaozhu": {
      "cwd": "/home/dsw/文档/deepseek-harness/default-workspace",
      "feishu": { "appId": "cli_xxx", "appSecretPath": "~/.codes/secrets/xxx_secret" }
    }
  },
  "allowedChats": [],
  "groupRequireMention": true
}
```

| 字段 | 说明 |
|---|---|
| `projects.<alias>.feishu.appId` / `appSecretPath` | 飞书应用与 secret 文件（一行，权限 600） |
| `projects.<alias>.cwd` | 该项目会话的默认工作目录 |
| `allowedChats` | 空 = 接受所有私聊 + 所有群 @；否则只接受列出的 chat_id |
| `groupRequireMention` | 群聊必须 @ 机器人才响应 |
| `dshBin` `dshArgs` `webPatch` `patch` | 一般不用改 |

一个 chat 第一次收到哪个 bot 的消息，就绑定到那个项目（持久化在 `state.json`）。

## 飞书里的命令

| 命令 | 作用 |
|---|---|
| `/new` | 新建会话（丢上下文，保留项目与 cwd） |
| `/stop` 或卡片上的 ⏹ | 中断当前任务 |
| `/status` | 会话、工作目录、运行状态 |
| `/model` / `/model <名>` | 查看 / 切换模型（仅本会话） |
| `/cwd <路径>` | 切换工作目录（新建会话） |
| `/sessions` | 列出可恢复会话 |
| `/help` | 帮助 |

其他消息直接发给 agent。同一 chat 同时只跑一个任务，后续消息排队（单槽，再发替换）。

## 权限与模型

- **权限**：`acp.patch.yml` 固定为 `danger-full-access` + `approval: never`。
  飞书发来的任务无人值守，不能等审批；因此 **bot 的私聊/群成员就是权限边界**，慎加人。
  审批卡片代码仍在（`onPermission`），若改回 `ask` 策略可直接用。
- **模型**：启动时读取 `~/.dsh/profiles/web/cordis.patch.yml` 的 `agent-default-model`，
  注入 `DSH_ACP_PROVIDER/MODEL`。GUI 改默认模型后 **重启服务** 生效。
  `/model` 切换只影响当前会话。

## 运维

```sh
systemctl --user status dsh-feishu
journalctl --user -u dsh-feishu -f              # 崩溃兜底
tail -f ~/.dsh-feishu/logs/bridge.log            # 主日志（含 [dsh] 子进程输出）
```

- `~/.dsh-feishu/` 只有运行期文件：`config.json`（项目/bot 配置，无密钥）、`state.json`（chat → {project, sessionId, cwd}，删掉即全部重新绑定）、`logs/`。**不存 API key**——凭据走 DSH 的 `~/.dsh/.credentials.yaml`，GUI 里改了这里自动一致。
- ACP 子进程按需启动，崩溃后下一条消息自动重拉；会话从 `state.json` resume。
- 升级 DSH 后 `dshBin` 的 npx 缓存路径会变，改 `config.json` 的 `dshBin` 并重启。

## 文件

| 文件 | 作用 |
|---|---|
| `feishu-dsh-bridge.mjs` | 主程序 |
| `acp.patch.yml` | DSH `acp` profile 的 overlay（权限 + 模型来源） |
| `acp-probe.mjs` | 不经飞书，直接对 ACP 发一条 prompt 的探针 |
| `smoke3-perm.mjs` | 用假 Lark SDK 跑审批卡流程的本地冒烟（需 `ask` 策略） |
| `steer-plugin/` + `steer.patch.yml` | 侧车插件：unix socket 上接收 `{sessionId,text}`，对运行中的 agent 调 `steer()`；bridge 以第三个 `--patch` 挂载 |
| `smoke-steer.mjs` | 并入消息的端到端冒烟 |
