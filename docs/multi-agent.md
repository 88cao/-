# 接入不同 AI / Agent 的四种方式

技能本身不绑定模型：所有能力都是 `node scripts/mhr.js` 的子命令，外加一个 MCP stdio 服务。  
Agent 只负责“决定调哪个命令、怎么解读 findings”，模型可以是 Claude、GPT、DeepSeek、Qwen、本地 Ollama 或自研模型。

## 方式一：Agent Skill（Claude Code / Codex / 支持 SKILL.md 的宿主）

把整个 `master-hw-review/` 放到宿主的 skills 目录：

```text
~/.claude/skills/master-hw-review/        # 用户级
<project>/.claude/skills/master-hw-review/ # 项目级
```

宿主导入 `SKILL.md` 后，Agent 会按里面的工作流调用：

```bash
node scripts/mhr.js review --project <工程> --live
node scripts/mhr.js patch plan --project <工程>
```

Codex CLI 一类只读 `AGENTS.md` 的宿主，在项目根加一行：

```markdown
硬件评审请先读 `master-hw-review/SKILL.md`，按其“快速开始”执行；不要凭记忆给器件参数。
```

## 方式二：MCP（Claude Desktop / Cursor / Cline / 自研 Agent）

```json
{
  "mcpServers": {
    "master-hw-review": {
      "command": "node",
      "args": ["D:/path/to/master-hw-review/scripts/mcp-server.js"],
      "env": {
        "MHR_CLI": "D:/installfile/lceda-pro/lceda-pro.exe"
      }
    }
  }
}
```

工具：

| 工具 | 用途 |
| --- | --- |
| `review_project` | 审查工程，返回评分/Top findings/报告路径 |
| `get_findings` | 读结构化 findings |
| `plan_patch` | 生成 ECO 计划 |
| `apply_patch` | 生成修订版并复验（需 `confirm=true`） |
| `verify_revision` | 修订版与基线对比 |
| `validate_factcards` | 校验事实卡 |

Agent 的典型对话：

> “用 master-hw-review 审一下 `D:/work/24v-io`，开 live，重点看电源和接口。”
>
> Agent → `review_project({project, live:true})` → 读 Top findings → 需要时 `plan_patch`/`apply_patch`。

## 方式三：任意 OpenAI 兼容模型（DeepSeek / Qwen / Moonshot / vLLM / Ollama）

```bash
# DeepSeek
export MHR_LLM_PROVIDER=openai
export MHR_LLM_BASE_URL=https://api.deepseek.com/v1
export MHR_LLM_MODEL=deepseek-chat
export MHR_LLM_API_KEY=sk-...

node scripts/mhr.js review --project <工程> --live --semantic
```

```bash
# 本地 Ollama（无需联网）
export MHR_LLM_PROVIDER=openai
export MHR_LLM_BASE_URL=http://localhost:11434/v1
export MHR_LLM_MODEL=qwen2.5:14b
export MHR_LLM_API_KEY=ollama
```

```bash
# Anthropic
export MHR_LLM_PROVIDER=anthropic
export MHR_LLM_MODEL=claude-3-5-sonnet-latest
export MHR_LLM_API_KEY=sk-ant-...
```

```bash
# 任意 CLI 模型
export MHR_LLM_PROVIDER=cli
export MHR_LLM_CMD="ollama run qwen2.5:14b"
# 或 MHR_LLM_CMD="claude -p" / "codex exec" / 自研脚本
```

只有 `--semantic` 和 `facts extract` 会调用模型；确定性审查不需要模型，断网也能跑。

## 方式四：CI / 脚本 / 工作流平台（n8n、Dify、Jenkins、GitLab CI）

用退出码卡门禁：

```bash
node scripts/mhr.js review --project <工程> --live --fail-on critical
# 有 critical/veto 时退出码 2
```

或读取 `review/summary.json`：

```json
{
  "score": 0,
  "verdict": "禁止投产：存在安全/失效底线问题",
  "counts": { "veto": 2, "critical": 5, "major": 10, "minor": 1 },
  "top": [{ "id": "DER-001:U1", "title": "U1 输入电压 超过绝对最大额定值", "severity": "veto" }]
}
```

n8n/Dify 里用“执行命令/代码”节点调用同一 CLI；不需要额外服务。  
需要 HTTP 时，可把 CLI 包一层 20 行的 Express/FastAPI，或直接用 MCP HTTP 模式（宿主支持时）。

## 模型选择建议

| 任务 | 建议 |
| --- | --- |
| 事实卡 PDF 提取 | 长上下文、强指令跟随（Claude/GPT-4o/Qwen-Long） |
| 跨域语义审查 | 推理强的模型（Claude Sonnet/GPT-4o/DeepSeek-R1） |
| 批量 CI | 小模型 + 确定性规则为主；语义审查可关闭 |
| 离线/保密项目 | 本地 Ollama/vLLM；或 `--llm none` 只用确定性规则 |

## 安全与隐私

- 工程数据只在本地读取；只有开启 `--semantic` / `facts extract` 时，**审查摘要**才会发给你配置的模型接口。
- 报告与证据不写 API key；`doctor` 只显示 provider/model/是否有 key。
- 补丁默认生成修订版，不改原工程；原工程快照在 `.mhr/snapshots`，可回滚。
