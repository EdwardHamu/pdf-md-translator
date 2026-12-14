# pdf-generic-translator

从 [neavo/LinguaGacha](https://github.com/neavo/LinguaGacha) 提取并独立实现的 PDF 提取封装与多模态转 Markdown 工具（**默认保持原语言，不翻译**），支持 **OpenAI API**、**本地 `agy` CLI**、**本地 `pi` CLI** 三种执行后端，并支持通过 **`config.json`** 平替命令行参数。

## 安装

```powershell
cd E:\Code\pj\pdf-generic-translator
npm install
copy config.example.json config.json
```

## 使用 `config.json` 平替命令行参数

在项目根目录创建 `config.json`（参考 `config.example.json`），优先级为：**命令行参数 > `config.json` > `.env` > 默认值**。

例如在 `config.json` 中配置好 `backend`、`input`、`pi.model` 等参数后，直接执行：

```powershell
node src/cli.mjs run
```

也可以通过 `--config` 指定自定义配置文件：

```powershell
node src/cli.mjs run --config my-config.json
```

## `pi` CLI 指定模型

`pi` 支持通过 `--provider` 与 `--model`（支持 `provider/id` 和 `:<thinking>` 后缀）指定模型：

```powershell
# 查看本地 pi 可用的模型列表
node src/cli.mjs pi-models

# 命令行指定模型
node src/cli.mjs run path\to\book.pdf --backend pi --model anthropic/claude-sonnet-4-5 --thinking medium --overwrite
# 或分开指定 provider 和 model
node src/cli.mjs run path\to\book.pdf --backend pi --provider openai --model gpt-4o --overwrite
```

或在 `config.json` 中配置：

```json
{
  "backend": "pi",
  "input": "path/to/book.pdf",
  "overwrite": true,
  "pi": {
    "provider": "",
    "model": "anthropic/claude-sonnet-4-5",
    "thinking": "medium"
  }
}
```
