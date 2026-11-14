# 回归测试管理

统一入口：在项目根目录使用 `engine/.venv/Scripts/python.exe manager/regression.py`。
测试清单和固定输入位于 `engine/tests/fixtures/regression/`，运行产物统一进入 `.desktop/test-runs/`，不进入真实媒体库或生产数据目录。

## 常用命令

```powershell
# 全部固定回归
engine/.venv/Scripts/python.exe manager/regression.py
# 查看用例 / 仅运行识别回归 / 仅运行一个用例组
engine/.venv/Scripts/python.exe manager/regression.py --list
engine/.venv/Scripts/python.exe manager/regression.py --suite recognition
engine/.venv/Scripts/python.exe manager/regression.py --case historical-identity
# 显式保留调试工作区
engine/.venv/Scripts/python.exe manager/regression.py --case subtitle-reuse --keep-workdir
# 其他命令也使用同样的隔离与清理流程（不通过 shell 执行）
engine/.venv/Scripts/python.exe manager/regression.py -- node --test manager/subtitle-index.test.cjs
# 清理已结束运行的超额现场与过期报告
engine/.venv/Scripts/python.exe manager/regression.py --cleanup
```

## 保留规则

- 成功：自动删除该用例的工作区和日志，只在报告中保存命令、用时、简短结果。
- 失败或超时：仅保留失败用例的工作区与日志，默认保留最近 5 次失败运行。可用 `--keep-failures N` 调整。
- 报告：默认保留最近 20 次；尚保留现场的失败运行、显式保留和进行中的运行不受报告数量限制。
- `--keep-workdir`：明确保留，不自动淘汰。调试完后手动删除对应运行目录。
- 异常退出：下次运行识别已退出的所有者进程，将现场标为 abandoned，纳入失败保留规则。活跃运行和没有管理标记的目录不会被删除。
- `--timeout` 默认每组 300 秒，超时会终止该组子进程树并保留证据。

每个运行有 `run.json` 所有权标记和 `report.json`。报告包括 Git 提交、工作区是否有未提交内容、源码摘要（含未提交的新代码和 fixture）、命令、Python 路径、联网模式、退出码与结果。完整失败日志放在 `logs/`，失败现场在 `work/<case-id>/`。

## 隔离与联网

每组使用独立的 TEMP、配置、整理数据和应用数据目录。配置中的所有输出均指向该组工作区；不读取生产 `.bgm-storage.json` 作为测试数据源。用例本身也必须使用生成文件或 fixture，不能写真实媒体路径。

默认拦截 Python/Node 的外部网络，允许 loopback 测试服务。固定识别回归使用本地输入、明确预期和已有 mock，不依赖实时搜索结果。需要联网核验时显式加 `--online`，报告会标记，不能将其当作离线固定回归的替代。Electron 原生网络、外部程序的联网不属于这些语言级拦截范围；此类端到端测试应单独管理并明确使用联网模式。

## 新增 case

1. 把最小输入和人工确认的预期放进 `engine/tests/fixtures/regression/`；用相对路径和可生成的零字节媒体占位，不复制真实视频。
2. 添加实际读取 fixture 并验证行为的测试。需要 HTTP 响应时保存最小静态快照，用 mock 或 loopback 服务回放。
3. 在 `suites.json` 加唯一的 `id`、`suite`、项目内 `cwd` 和参数数组。支持 `{python}`、`{project}`、`{workspace}`。
4. 修 bug 后更新代码，不通过重写预期结果让失败消失。联网响应或生产库记录不能自动升级成正确答案。

旧全库识别实验的 manifest、JSONL、HTML 报告继续保留在 `.desktop/library-regression/`。旧脚本归档，不能再作为默认入口；新的固定离线回归不宣称重新覆盖了旧实验中的全部联网样本。需要保留的新失败应缩减成 fixture，而非继续新增 final/fixed/replay 脚本。

## 历史临时目录

`--cleanup-legacy` 仅清理 TEMP 直属的旧 `bgm-regress-*`：必须全部是无链接、单硬链接的空占位文件或 JSON/JSONL，发现其他内容会在删除前整体停止。清理前自动检查旧 Python 回归进程，仍在运行或检查失败时停止。Electron 运行时、浏览器 profile、下载目录和生产数据不在此命令范围内。

报告和操作日志的原子替换会对 Windows 短暂共享锁做最多约 0.51 秒的有限重试；持续拒绝访问仍失败，保留旧文件，不重试整组回归。
