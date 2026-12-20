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

## 漫画模式：默认直接生成双层 OCR PDF

`document` 仍是默认模式。漫画模式需要支持图片输入的模型，支持 `agy`、`pi` 及兼容的视觉 API。可沿用已有 `config.json`，无需安装 OCR 软件。

```powershell
# 保留原画，在原页上增加可搜索、可复制的不可见原文层
node src/cli.mjs run book.pdf --mode comic

# 已有完整工作包时直接离线导出；不会调用模型，也不会改写工作包
node src/cli.mjs export-ocr-pdf work/book.comic/package --out book-v2.ocr.pdf

# 输出含分镜图片、原文和译文的 Markdown，并额外导出嵌字 PDF
node src/cli.mjs run book.pdf --mode comic --target 中文 --typeset

# 复用已翻译的工作包重新嵌字，不调用模型；必须使用新的输出文件名
node src/cli.mjs export-comic work/book.comic/package --out book-v2.pdf
```

漫画模式默认在工作目录生成 `book.ocr.pdf`，保留 `package/` 供续跑和校订。默认工作目录为 `work/book.comic/`，自定义 `workdir` 时直接用该目录。用 `--ocr-out 新名称.pdf` 指定新路径；不会覆盖已有 PDF。`--no-ocr-pdf` 可关闭自动导出。默认不生成 EPUB、分镜 Markdown 或转换结果压缩包；如需 Markdown，可另用 `export-md`。`--typeset` 是额外的译文擦字排版功能，不是不可见 OCR 层。

- 漫画固定每次处理一页。长边优先级为 `--max-edge` > `comic.maxEdge` > 4096，独立于普通文档的 `maxEdge`。放大不能恢复原图缺失的细节。
- 默认顺序：整页初识 → 4 个重叠分块一次独立查漏 → 跨分镜合批精读 → 整页复核 → 复核新增区域补读 → 像素边界校准。分块会额外调用一次模型，不保证每页都能减少请求。启用全部阶段且无缓存时，一页请求数为 `3 + ceil(初次精读框数 / 每批框数) + ceil(复核补读框数 / 每批框数)`。这是后端调用次数，不含 CLI 自身内部请求。
- `comic.refineStrategy` 默认 `auto`：精读手写字、音效、不确定或缺字、小字、缺少所需行/词定位及分块新增区域。`all` 强制精读所有区域。`regionBatchSize` 默认 6（1–12），`concurrency` 默认 2（1–8），只并发同一页的独立精读批次。限流时可使用 `--concurrency 1`。同分镜用分镜图作上下文，跨分镜用整页图。
- `tileScan`、`refineReviewAdditions`、`pixelCalibration` 默认开启；可分别用 `--no-tile-scan`、`--no-refine-review-additions`、`--no-pixel-calibration` 关闭。像素校准只处理有充分笔画证据的框，复杂底图和倾斜区域可能保留模型坐标。两轮精读均受 `regionRecognition` 控制。
- `stageCache` 默认开启。整页、分块、独立精读批次、复核和补读的有效结果暂存在 `package/.comic-cache/page-N/`。中断后用相同参数重跑，已完成阶段可复用；写入 `items.json` 后清理该页缓存。`--no-stage-cache` 关闭页内缓存，`--force` 忽略已有缓存和已完成页。仅改变并发数不要求重做 OCR。查看 `items.json` 的 `comic.stats` 获取实际请求、阶段命中、补检和校准数量。
- 见 `config.example.json` 的 `comic` 对象。`detectHandwriting`、`detectOutsideBubbleText`、`detectSoundEffects` 控制专项检查提示；`regionRecognition`、`secondPassReview` 可分别关闭局部精读、整页复核。`markUncertainText` 只控制 Markdown 的 **[待核对]** 提示，不改变嵌字安全检查。
- `box` 为相对于旋转后整页的 `[左, 上, 右, 下]`，左上为原点，宽高分别归一化到 1000。切换目标语言或识别参数可能重新识别。模型在所有阶段都漏掉的文字仍需人工检查。

### JSON 容错与仅重试失败页

更新后先执行 `npm install`，安装 `jsonrepair`。现有配置无须修改。漫画模式会在解析前把每次 CLI 标准输出或 API 返回的模型文本保存到 `package/logs/raw/page-N/*.txt`。报告 `logs/comic-report.json` 的 `rawResponses` 可定位本次响应。原始日志含书中文字和可能的 CLI 元数据，请注意磁盘空间和分享范围；旧版未留存的响应无法补回。

1. 先尝试本地解析、转义字符串中的控制字符、用 `jsonrepair` 修复语法，检查修复前后的内容是否一致。不能确认的截断、重复键和实质性内容变更不能直接作为成功结果。
2. 本地无法修复时，对符合条件的输出尝试一次仅文本的模型格式修复，再按配置重新发出原识别请求。模型修复及重试可能额外计费。修复结果仍须通过结构和各阶段校验。
3. 精读批次持续出现 JSON 解析错误时按区域数量递归拆半，最小为单个区域，独立保存成功子批次。最终复核解析失败时可沿用已有非空、已校验的草稿，将该页所有区域标为待核对，并记录 `review-fallback`。这不是复核成功；可用指定页码重新识别。无有效草稿、鉴权或磁盘错误不走此回退。

顶层 `jsonRecovery` 选项不改变识别签名。`retries` 是每个请求额外的识别重试次数（默认 1，0–3）；`modelRepair` 和 `reviewFallback` 默认均为 `true`。`--json-retries 0` 不关闭模型格式修复，若不希望额外格式修复调用，还需要 `--no-model-json-repair`。`--no-review-fallback` 要求严格完成复核。

```powershell
# 默认只处理工作包中已失败的 PENDING/FAILED 页，跳过从未处理的 NONE 和已完成页
node src/cli.mjs retry work/book.comic/package
# 指定物理页码或范围（包含已完成页时会重新识别这些页）
node src/cli.mjs retry work/book.comic/package --pages 43,53,132-134 --json-retries 2
# 全部完成后单独导出；也可重新执行原 run 命令以生成全部输出
node src/cli.mjs export-ocr-pdf work/book.comic/package --out book.ocr.pdf
```

`retry` 仅更新工作包，不重建、打包或生成电子书。应沿用原识别参数（尤其是 `--target` 及坐标精度），不要加 `--force`、`--repack` 或 `--overwrite`。

### 跨后端续跑

漫画模式默认复用同一工作包中的有效结果。切换 `agy` / `pi` / `api`、模型、provider、effort、thinking、并发数或每批框数，不会单独触发已完成页重做。无须修改配置或手动迁移旧的 `items.json`。新页在 `comic.execution` 中记录完成时的执行参数，`comic.cachedStages` 记录命中的阶段来源；后端未指定具体模型时模型名可能为空。旧页保留原签名，报告从中读取执行信息。

- `PROCESSED` 且识别选项、渲染尺寸和目标语言一致的结果才能复用；高精度任务可满足低精度请求，反向则需重新识别。未完成页按物理页码继续处理。`run` 和 `convert` 会先列出各后端复用的页数，再按 PDF 物理页码显示开始、成功和失败。全书完成数 = 复用页 + 本轮成功页；本轮已处理数 = 成功页 + 失败页。失败原因即时显示，失败页不计入全书完成数。
- 新阶段缓存与执行后端无关，仍校验原稿摘要、页面尺寸、任务和阶段输入及数据校验值。旧阶段只存哈希；通过当前参数和同包旧签名尝试还原，匹配不了的阶段会重新运行。调整批次划分、前页上下文等可能改变阶段输入。
- 希望用新模型重新识别全部页面时显式传 `--force`。不要同时启动两个进程写同一工作包。

### 坐标恢复、复核漏项与失败续跑

- 缺失或无效的坐标可从文本完整匹配的词框、行框或分镜内的文字区域推算。复核中的空占位还可复用同一分镜内匹配的精读框和原文，标记为待核对。报告中的 `coordinate-restored` 事件记录来源和坐标；没有可靠依据时仍报错，不编造文字位置。坐标恢复只处理本次需要识别的页面，不影响既有完成页。

- 复核时结合坐标重叠、文字相似度和片段覆盖关系，修复重新编号的 ID、合并被完整文本覆盖的片段，并保留不同位置的重复对白。仍有遗漏时，按 `regionBatchSize` 分批将缺失区域单独裁图补读一次；未能确认的区域沿用已有精读结果，标为 `uncertain`，默认在 Markdown 中显示 `[待核对]`，不做可见擦字。补读会产生额外请求。
- `package/logs/comic-report.json` 按页记录状态、错误、补救事件、模型调用统计及 `manualReviewIds`。`responses` 指向 `package/logs/review/page-N/` 下的复核和补读结构化原始响应（校验前保存，不含 CLI 原始日志）。这些文件含书中文字，分享工程包前请检查。
- 单页数据异常时记录失败并继续后页；若最后仍有失败页，命令以非零状态退出，不生成不完整的成书。鉴权、启动或存储等系统错误会提前停止。解决问题后保持同一工作目录和识别参数，直接重跑原命令；不要使用 `--force` 或 `--repack`，以免重新处理或丢失缓存。
- **嵌字是保守的白底替换，不是复杂背景修复。** 使用内置简体中文字体横排，自动换行和缩放。遇到 `uncertain`、重叠、背景复杂、艺术音效字、字体缺字或放不下等情况保留原画。查看命令输出的 `comicReport.skipped`（独立导出为 `skipped`），按页码、分镜、区域和原因校对。输出是栅格化 PDF，不保留可选择的文本层或原 PDF 交互功能。

运行 `node --test` 执行本地测试。测试使用合成 PDF 和模拟模型响应，不测量真实手写体识别准确率。

## 双层 PDF 的原文定位和兼容性

- `ocrPdf.enabled` 默认开启，`ocrPdf.coordinateLevel` 默认 `word`，`ocrPdf.out` 可指定新文件。`run` 不再自动导出 EPUB，旧工作包可直接用于 `export-ocr-pdf`。独立 `export-epub` 仅供旧流程使用。
- 使用 PDF 文本渲染模式 `3 Tr` 和 Unicode 映射，在原始 PDF 内容流之外添加不可见原文，不重绘原画。支持增量保存的 PDF 保留原始文件字节作为前缀。原页面已有完整同文时跳过，部分已有文字可能出现重复。原文件含签名时，修改后的副本不保证签名有效。
- `targetLang` 决定是否生成译文，但不可见层始终读取 `source`。`--coordinate-level word` 在缺少可靠词框时退回行框或区域框。`counts.words/lines/regions` 是各精度实际写入的文本块数；无可辨原文的区域不添加占位文字。文字选择的位置和顺序受 OCR 坐标及阅读器影响。
- `items.json` 中 `comic.panels[].regions[]` 可含 `lines[].words[]`。所有框均采用整页 0–1000 坐标，`angle` 为顺时针角度，`writingMode` 支持 `horizontal-tb`、`vertical-rl`、`vertical-lr`。人工校订 `source` 后，若细粒度文本不再匹配，会回退到较粗坐标，不会用旧词覆盖校订结果。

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
