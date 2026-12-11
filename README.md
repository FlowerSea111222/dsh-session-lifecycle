# dsh-session-lifecycle

给 DeepSeek Harness（DSH）的会话行加一套「会话生命周期」动作：右键 → **交接并收走… / 只生成交接文档 / 永久删除**。

![预览](docs/preview.svg)

## 为什么需要它

DSH 的会话列表只提供「归档」：归档只是把会话 id 写进 `workspace.json` 的 `archivedSessionIds`，正文仍留在磁盘上，会话越攒越多，列表也不见干净。真正的删除又是不可逆的。

这个插件补上两者之间的那一档：**收走（sweep）**——先把这次会话总结成一份交接文档，再把整个会话目录挪进冷存储。列表立刻干净，数据一点不丢，随时能搬回来。

## 三种动作

| 动作 | 磁盘 | 列表 | 可恢复 | 用途 |
| --- | --- | --- | --- | --- |
| 交接并收走（默认） | 目录移到冷存储 | 行消失 | 可（设置页一键搬回） | 上下文太长了，换新会话继续干 |
| 只生成交接文档 | 原地不动 | 行还在 | — | 只是想留一份进度快照 |
| 永久删除 | 目录递归删除 | 行消失 | 不可 | 真不要了 |

## 交接文档

文档完全由 Host 从会话日志（`session.vN.jsonl` 或 `.zstd`）机械抽取，**不经过任何模型**，所以不会凭空编造「已完成」。九个固定段落：

1. 任务目标 —— 依次列出用户提过的每个诉求
2. 最后进展 —— 末尾几条助手回复
3. 改动文件 —— 写入过的路径（来自工具参数）
4. 查阅文件 —— 只读过、没改过的路径
5. 执行命令 —— 跑过的 shell 命令
6. 遇到的问题 —— 工具结果里匹配错误关键字的行
7. 待办 —— 从用户消息里抽的 TODO 句
8. 不要做什么 —— 防止新会话重复踩坑的硬约束
9. 新会话开场白 —— 可直接粘到新会话里的自包含提示词

设置里可以关掉命令段（`includeCommands`），也可以限制引用多少条用户原话（`maxUserAsks`）。

## 设置页

设置 → 会话生命周期：

- 交接文档目录、冷存储目录（默认都在 `<DSH_HOME>/session-lifecycle/` 下）
- 收走后是否顺带移出列表（`sweepAfterHandoff`，默认开）
- 交接文档选项：命令段、用户原话条数
- 长上下文提醒阈值（`autoWarnThreshold`，默认 45000 tokens）与开关
- 最近交接文档列表、冷存储会话列表（带「搬回来」按钮）

## 安全设计

| 检查 | 拒绝时的提示 |
| --- | --- |
| 该会话没有任何正在运行的活动（agent / 子代理 / 后台任务 / 定时任务） | 这个会话还有正在运行的工作，先停止再操作 |
| 目标正是当前窗口打开的会话 | 这个会话正在当前窗口打开，请先切换到别的会话 |
| 磁盘布局符合 `<root>/--<项目>--/<会话id>/session.vN.jsonl.zstd` | 会话目录结构不符合预期，已中止 |
| 目录未被其它程序独占（EBUSY/EPERM/EACCES/ENOTEMPTY 按 50/100/200/400/800 毫秒退避重试） | 有其他程序占用着这个会话的文件，请稍后重试，或重启 DSH |
| 搬回时原目录已被新同名会话占用 | 原目录已有同名会话，未覆盖 |

移动用 rename，跨卷失败（EXDEV）时退化为复制 + 删除源，原子性由 rename 保证；搬走的目录与会话自己在磁盘上写的完全一致。

搜索索引（sqlite）不需要手工清理：DSH 的搜索服务每次检索时会与持久化快照对账，发现来源已删除会自动清掉对应文档。

## 限制

- 冷存储里的会话在 DSH 侧等同于「不存在」，设置页是本插件唯一入口；删除整个 `<DSH_HOME>/session-lifecycle/archive` 等于永久丢弃。
- 只处理会话的持久化数据（会话目录）与列表记录；不触碰工作区本身。
- 还没有任何消息的「新建会话」占位行由 DSH 内核决定不挂右键菜单，这类行看不到菜单项不是本插件按会话挑选。
- 依赖 DSH 的会话持久化与扩展点（`sessionPersistence`、`workspaceRegistry`、`contextMenus`、`shell.overlay`、`settings.section`）。接口变更时需同步调整。

## 仓库结构

```
index.js            Host 半：/dsh-session-lifecycle/api/{settings,archive,handoffs,delete,handoff,sweep,restore}
handoff.js          会话日志 → 九段式交接文档（纯函数，可单测）
client.js           Client 半：右键菜单 + 三选一对话框 + 设置页
cordis.patch.yml    注册 bundle
locale/{en,zh}.json 插件页的标题/描述/详情
docs/               详情图（DETAIL.md 为插件页正文）
icon.svg            插件图标
test-host.mjs       离线测试（假 ctx，跑通全部路由与错误分支）
```

## 开发

```bash
node --check index.js && node --check client.js && node --check handoff.js
node test-host.mjs
```

## License

MIT